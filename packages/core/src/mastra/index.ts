/** Docs for this @mastra/core version are bundled at node_modules/@mastra/core/dist/docs/SKILL.md. Read it before guessing APIs from these types. */

import { TTLCache } from '@isaacs/ttlcache';
import type { Agent } from '../agent';
import { getExecutionClaimScope } from '../agent/durable/execution-fence';
import {
  abandonDurableAgentExecutions,
  getActiveDurableAgentWorkflowExecutions,
  getExecutingInstances,
  isDurableAgentExecutionDetached,
} from '../agent/durable/run-registry';
import type { RunHooks } from '../agent/run-hooks';
import { hasDurableExecution } from '../agent/streams/execution-capability';
import type { ExecutionEngineDefaults } from '../agent/streams/execution-policy';
import { agentThreadStreamRuntime } from '../agent/thread-stream-runtime';
import type { DurableAgentLike } from '../agent/types';
import { isDurableAgentLike } from '../agent/types';
import type { AgentController } from '../agent-controller';
import { assertAgentIdentityLicensed } from '../auth/ee';
import { BackgroundTaskManager } from '../background-tasks';
import type { BackgroundTaskManagerConfig } from '../background-tasks/types';
import type { BundlerConfig } from '../bundler';
import { InMemoryServerCache } from '../cache';
import type { MastraServerCache } from '../cache';
import { AgentChannels } from '../channels';
import type { ChannelProvider, ChannelsResolver } from '../channels';
import type { ChannelConnections } from '../channels/connection';
import type { Classifier, ClassifierQuestions } from '../classifier';
import { EXPERIMENT_WORKFLOW_ID } from '../datasets/experiment/workflow-id.js';
import { DatasetsManager } from '../datasets/manager.js';
import type { IDeployer } from '../deployer';
import type { IMastraEditor } from '../editor';
import { MastraError, ErrorDomain, ErrorCategory } from '../error';
import type { MastraScorer } from '../evals';
import { EventEmitterPubSub } from '../events/event-emitter';
import type { PubSub } from '../events/pubsub';
import { isRunLocalTopic } from '../events/topics';
import type { Event, EventCallback } from '../events/types';
import type { Harness } from '../harness';
import { AvailableHooks, deregisterHook, registerHook } from '../hooks';
import type { AgentIdentity } from '../identity/ee';
import type { Knowledge } from '../knowledge';
import { LicenseClient } from '../license';
import type { MastraModelGatewayInterface } from '../llm/model/gateways';
import { getGatewayId } from '../llm/model/gateways';
import { defaultGateways } from '../llm/model/gateways/defaults';
import {
  LogLevel,
  noopLogger,
  ConsoleLogger,
  DualLogger,
  isAdaptableLogger,
  resolveTraceFields,
  isObservabilityExportSuppressed,
  createExportSuppressedLogger,
} from '../logger';
import type { IMastraLogger, LoggerAdapterOptions } from '../logger';
import type { MCPServerBase } from '../mcp';
import type { MastraMemory } from '../memory';
import type { NotificationDispatchConfig } from '../notifications/workflow';
import {
  buildNotificationDispatchSchedule,
  createNotificationDispatchWorkflow,
  hasPendingDeferredNotifications,
  NOTIFICATION_DISPATCH_SCHEDULE_ROW_ID,
} from '../notifications/workflow';
import type {
  DefinitionSource,
  ObservabilityEntrypoint,
  ObservabilityExporter,
  ObservabilityInstance,
  LoggerContext,
  MetricsContext,
  TracingContext,
} from '../observability';
import { NoOpObservability, noOpLoggerContext, noOpMetricsContext } from '../observability';
import { initContextStorage } from '../observability/context-storage';
import { resolveCurrentSpan } from '../observability/utils';
import type { Processor } from '../processors';
import { RequestContext } from '../request-context';
import type { AgentScheduleHandler } from '../schedules/define';
import { metadataEqual, targetsEqual } from '../schedules/row-diff';
import { Schedules } from '../schedules/schedules';
import type { SchedulesConfig, ScheduleHooks } from '../schedules/types';
import type { MastraServerBase } from '../server/base';
import type { ApiRoute, Middleware, ServerConfig, ServerConfigInput, StudioConfig } from '../server/types';
import type { SignalProvider } from '../signals/signal-provider';
import type { MastraCompositeStore, WorkflowRuns } from '../storage';
import { InMemoryStore } from '../storage';
import { BackgroundTasksInMemory } from '../storage/domains/background-tasks/inmemory';
import { InMemoryDB } from '../storage/domains/inmemory-db';
import type { Schedule, ScheduleUpdate, SchedulesStorage } from '../storage/domains/schedules/base';
import type { WorkflowsStorage } from '../storage/domains/workflows/base';
import { WorkflowsInMemory } from '../storage/domains/workflows/inmemory';
import { runOutsideRunFenceScope } from '../storage/run-fencing';
import type { RunFence, RunOwnershipRecord } from '../storage/run-fencing';
import { augmentWithInit, getStorageSource } from '../storage/storageWithInit';
import type { StorageResolvedPromptBlockType, WorkflowRun } from '../storage/types';
import { trackFeatureUsage } from '../telemetry/feature-telemetry';
import type { ToolLoopAgentLike } from '../tool-loop-agent';
import { isToolLoopAgentLike, toolLoopAgentToMastraAgent } from '../tool-loop-agent';
import type { ToolAction, ToolPayloadTransformPolicy } from '../tools';
import { normalizeToolPayloadTransformPolicy } from '../tools/payload-transform';
import type { MastraTTS } from '../tts';
import type { MastraIdGenerator, IdGeneratorContext } from '../types';
import { readPositiveIntEnv } from '../utils';
import { waitMs } from '../utils/test-waits';
import type { Vault } from '../vault/ee';
import type { MastraVector } from '../vector';
import { OrchestrationWorker, SchedulerWorker, BackgroundTaskWorker } from '../worker';
import type { MastraWorker, WorkerDeps, WorkerStopOptions } from '../worker';
import { assertDrainTimeout } from '../worker/drain-timeout';
import { ORCHESTRATION_GROUP } from '../worker/workers/orchestration-worker';
import type { AnyWorkflow, Workflow } from '../workflows';
import { normalizeWorkflowBuilderDefinition } from '../workflows/builder';
import type { WorkflowBuilderDefinitionInput } from '../workflows/builder';
import type { DynamicWorkflowGraph, WorkflowRegistryIndex, WorkflowRegistrySchemas } from '../workflows/dynamic';
import {
  assertValidDynamicWorkflow,
  collectNestedWorkflowIds,
  rehydrateWorkflow,
  toJsonSchemaOrUndefined,
} from '../workflows/dynamic';
import { WorkflowEventProcessor } from '../workflows/evented/workflow-event-processor';
import {
  cancelNestedRun,
  createNestedRunParentStatusLookup,
  nestedRunParentOf,
  nestedRunRecoveryAction,
  nestedRunStatusOf,
} from '../workflows/nested-run-recovery';
import {
  renewWorkflowLease,
  repeatAfterSettled,
  runFenceConflictOf,
  WORKFLOW_RUN_LEASE_TTL_MS,
} from '../workflows/run-ownership';
import { computeScheduleDefinitionHash } from '../workflows/scheduler';
import type { WorkflowScheduleConfig, SchedulerConfig, Scheduler } from '../workflows/scheduler';
import { computeNextFire, toEpochMs } from '../workflows/scheduler/cron';
import type { WorkflowRunState, WorkflowRunStatus } from '../workflows/types';
import type { AnyWorkspace, RegisteredWorkspace, Workspace } from '../workspace';
import {
  declaredSchedulesOf,
  findFsAgentScheduleHandler,
  hasFsAgentSchedule,
  syncFsAgentSchedules,
} from './fs-agent-schedules';
import { createOnScorerHook } from './hooks';
import { __registerMastraCtor } from './mastra-ctor-holder';
import type { RunScope } from './run-scope';
import { createRunScope } from './run-scope';
import type { ConcurrencyLimiter } from './run-with-concurrency';
import {
  DEFAULT_RESTART_CONCURRENCY,
  createConcurrencyLimiter,
  normalizeConcurrency,
  runWithConcurrency,
} from './run-with-concurrency';
import type { VersionOverrides, VersionSelector } from './types';

function normalizeApiRoutes(routes: NonNullable<ServerConfigInput['apiRoutes']>): ApiRoute[] {
  return routes.flatMap(route => (Array.isArray(route) ? route : [route]));
}

function normalizeServerConfig({ apiRoutes, ...server }: ServerConfigInput): ServerConfig {
  return apiRoutes ? { ...server, apiRoutes: normalizeApiRoutes(apiRoutes) } : server;
}

/**
 * Creates an error for when a null/undefined value is passed to an add* method.
 * This commonly occurs when config is spread ({ ...config }) and the original
 * object had getters or non-enumerable properties.
 */
function createUndefinedPrimitiveError(
  type:
    | 'agent'
    | 'tool'
    | 'processor'
    | 'vector'
    | 'scorer'
    | 'classifier'
    | 'workflow'
    | 'mcp-server'
    | 'gateway'
    | 'memory'
    | 'knowledge'
    | 'workspace',
  value: null | undefined,
  key?: string,
): MastraError {
  const typeLabel = type === 'mcp-server' ? 'MCP server' : type;
  const errorId = `MASTRA_ADD_${type.toUpperCase().replace('-', '_')}_UNDEFINED` as Uppercase<string>;
  return new MastraError({
    id: errorId,
    domain: ErrorDomain.MASTRA,
    category: ErrorCategory.USER,
    text: `Cannot add ${typeLabel}: ${typeLabel} is ${value === null ? 'null' : 'undefined'}. This may occur if config was spread ({ ...config }) and the original object had getters or non-enumerable properties.`,
    details: { status: 400, ...(key && { key }) },
  });
}

/**
 * Whether the Mastra scheduler fires this workflow's declared schedules.
 * Only the default and evented engines are dispatched by it; other engines
 * (Inngest, Temporal) own their scheduling natively.
 */
function runsOnMastraScheduler(workflow: unknown): boolean {
  const engineType = (workflow as { engineType?: string }).engineType;
  return engineType === 'default' || engineType === 'evented';
}

/**
 * Reads the declarative schedule configs off a workflow, regardless of its
 * engine. Supports both the `getScheduleConfigs(): WorkflowScheduleConfig[]`
 * accessor and a legacy `getScheduleConfig(): WorkflowScheduleConfig | undefined`
 * fallback used in tests that inject a fake getter.
 */
function readWorkflowScheduleConfigs(workflow: unknown): WorkflowScheduleConfig[] {
  const w = workflow as {
    getScheduleConfigs?: () => WorkflowScheduleConfig[] | undefined;
    getScheduleConfig?: () => WorkflowScheduleConfig | WorkflowScheduleConfig[] | undefined;
  };
  if (typeof w.getScheduleConfigs === 'function') {
    return w.getScheduleConfigs() ?? [];
  }
  if (typeof w.getScheduleConfig === 'function') {
    const cfg = w.getScheduleConfig();
    if (!cfg) return [];
    return Array.isArray(cfg) ? cfg : [cfg];
  }
  return [];
}

/**
 * The declarative schedule configs the Mastra scheduler should register for a
 * workflow. Empty for engines the scheduler does not dispatch.
 */
function collectWorkflowScheduleConfigs(workflow: unknown): WorkflowScheduleConfig[] {
  return runsOnMastraScheduler(workflow) ? readWorkflowScheduleConfigs(workflow) : [];
}

/**
 * Whether `runId` names a scheduler-spawned run whose workflow events stay in the publishing
 * process: `sched_wf_<workflowId>_<timestamp>` for declarative schedules, or the notification
 * dispatcher's row. These ticks fire on every instance independently, so the `mastra.pubsub`
 * proxy publishes their events `localOnly`, and a broker never holds them.
 */
function isProcessLocalScheduledRunId(runId: string | undefined): boolean {
  if (!runId) {
    return false;
  }

  return runId.startsWith('sched_wf_') || runId.startsWith(`sched_${NOTIFICATION_DISPATCH_SCHEDULE_ROW_ID}_`);
}

/**
 * Builds the storage row id for a declarative schedule. Workflow and schedule
 * ids are URL-encoded so delimiters in user-supplied ids cannot collide
 * across workflows (e.g. `foo__bar` single vs `foo` array-entry `bar`).
 */
function encodeDeclarativeScheduleId(id: string): string {
  return encodeURIComponent(id).replaceAll('_', '%5F');
}

function declarativeScheduleRowId(workflowId: string, scheduleId?: string): string {
  const encodedWorkflow = encodeDeclarativeScheduleId(workflowId);
  if (scheduleId === undefined) return `wf_${encodedWorkflow}`;
  return `wf_${encodedWorkflow}__${encodeDeclarativeScheduleId(scheduleId)}`;
}

function legacyDeclarativeScheduleRowId(workflowId: string, scheduleId?: string): string {
  const encodedWorkflow = encodeURIComponent(workflowId);
  if (scheduleId === undefined) return `wf_${encodedWorkflow}`;
  return `wf_${encodedWorkflow}__${encodeURIComponent(scheduleId)}`;
}

/**
 * Determines whether a stored schedule row id belongs to one of the registered
 * workflows. Returns the owning workflow id when the row id either equals
 * `wf_<encoded(workflowId)>` (single-schedule form) or starts with
 * `wf_<encoded(workflowId)>__` (array form). Returns undefined when no
 * registered workflow owns the row.
 */
function ownerWorkflowIdForRow(rowId: string, workflowIds: Iterable<string>): string | undefined {
  for (const workflowId of workflowIds) {
    const prefix = `wf_${encodeURIComponent(workflowId)}`;
    if (rowId === prefix || rowId.startsWith(`${prefix}__`)) {
      return workflowId;
    }
  }
  return undefined;
}

/**
 * Decodes the owning workflow id directly from a `wf_<encoded>` /
 * `wf_<encoded>__<...>` row id without needing the workflow to be in the
 * current registry. Used to identify rows whose workflow has been deleted
 * from code so we can clean them up on startup.
 */
function ownerWorkflowIdFromRowId(rowId: string): string | undefined {
  if (!rowId.startsWith('wf_')) return undefined;
  const rest = rowId.slice('wf_'.length);
  const sep = rest.indexOf('__');
  const encoded = sep === -1 ? rest : rest.slice(0, sep);
  if (!encoded) return undefined;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return undefined;
  }
}

/**
 * Configuration interface for initializing a Mastra instance.
 *
 * The Config interface defines all the optional components that can be registered
 * with a Mastra instance, including agents, workflows, storage, logging, and more.
 *
 * @template TAgents - Record of agent instances keyed by their names
 * @template TWorkflows - Record of workflow instances
 * @template TVectors - Record of vector store instances
 * @template TTTS - Record of text-to-speech instances
 * @template TLogger - Logger implementation type
 * @template TVNextNetworks - Record of agent network instances
 * @template TMCPServers - Record of MCP server instances
 * @template TScorers - Record of scorer instances
 *
 * @example
 * ```typescript
 * const mastra = new Mastra({
 *   agents: {
 *     weatherAgent: new Agent({
 *       id: 'weather-agent',
 *       name: 'Weather Agent',
 *       instructions: 'You help with weather information',
 *       model: 'openai/gpt-5'
 *     })
 *   },
 *   storage: new LibSQLStore({ id: 'mastra-storage', url: ':memory:' }),
 *   logger: new PinoLogger({ name: 'MyApp' })
 * });
 * ```
 */
export interface Config<
  TAgents extends Record<string, Agent<any>> = Record<string, Agent<any>>,
  TWorkflows extends Record<string, AnyWorkflow> = Record<string, AnyWorkflow>,
  TVectors extends Record<string, MastraVector<any>> = Record<string, MastraVector<any>>,
  TTTS extends Record<string, MastraTTS> = Record<string, MastraTTS>,
  TLogger extends IMastraLogger = IMastraLogger,
  TMCPServers extends Record<string, MCPServerBase<any>> = Record<string, MCPServerBase<any>>,
  TScorers extends Record<string, MastraScorer<any, any, any, any>> = Record<string, MastraScorer<any, any, any, any>>,
  TTools extends Record<string, ToolAction<any, any, any, any, any, any>> = Record<
    string,
    ToolAction<any, any, any, any, any, any>
  >,
  TProcessors extends Record<string, Processor<any>> = Record<string, Processor<any>>,
  TMemory extends Record<string, MastraMemory> = Record<string, MastraMemory>,
  TChannels extends Record<string, ChannelProvider> = Record<string, ChannelProvider>,
  TClassifiers extends Record<string, Classifier<any>> = Record<string, Classifier<any>>,
  TKnowledge extends Record<string, Knowledge> = Record<string, Knowledge>,
> {
  /**
   * Agents are autonomous systems that can make decisions and take actions.
   * Accepts Mastra Agent instances, AI SDK v6 ToolLoopAgent instances,
   * and durable agent wrappers (e.g., InngestAgent from createInngestAgent).
   * ToolLoopAgent and durable agents are automatically handled during registration.
   */
  agents?: { [K in keyof TAgents]: TAgents[K] | ToolLoopAgentLike | DurableAgentLike };

  /**
   * Storage provider for persisting data, conversation history, and workflow state.
   * Required for agent memory and workflow persistence.
   */
  storage?: MastraCompositeStore;

  /**
   * Vector stores for semantic search and retrieval-augmented generation (RAG).
   * Used for storing and querying embeddings.
   */
  vectors?: TVectors;

  /**
   * Logger implementation for application logging and debugging.
   * Set to `false` to disable logging entirely.
   * @default `INFO` level in development, `WARN` in production.
   */
  logger?: TLogger | false;

  /**
   * How the configured logger integrates with Mastra observability.
   *
   * - `correlation` — inject `trace_id`/`span_id` into the logger's native
   *   records (stdout, transports) when a span is active. Requires a logger
   *   that supports adapters (e.g. `ConsoleLogger`, `PinoLogger`). Default: true.
   * - `export` — export log records to Mastra observability storage/exporters.
   *   Set to false to keep trace-correlated stdout without shipping logs.
   *   Default: true.
   */
  loggerOptions?: Partial<LoggerAdapterOptions>;

  /**
   * Workflows provide type-safe, composable task execution with built-in error handling.
   */
  workflows?: TWorkflows;

  /**
   * AgentControllers to host on this Mastra instance, keyed by id. Each
   * registered AgentController uses this Mastra (its storage, agents, gateways,
   * and observability) instead of building its own internal one, and is
   * reachable via {@link Mastra.getAgentController} /
   * {@link Mastra.listAgentControllers}. This is how a server exposes multiple
   * AgentControllers' sessions over HTTP.
   */
  agentControllers?: Record<string, AgentController<any>>;

  /**
   * Harnesses to host on this Mastra instance, keyed by id.
   *
   * @deprecated Use {@link MastraConfig.agentControllers} instead. `harnesses`
   * is retained as a backwards-compatible alias and will be removed in a future
   * major. Entries from both keys are merged, with `agentControllers` taking
   * precedence on key collisions.
   */
  harnesses?: Record<string, Harness<any>>;

  /**
   * Text-to-speech providers for voice synthesis capabilities.
   */
  tts?: TTTS;

  /**
   * Observability entrypoint for tracking model interactions and tracing.
   * Pass an instance of the Observability class from @mastra/observability.
   *
   * @example
   * ```typescript
   * import { Observability, MastraStorageExporter, MastraPlatformExporter } from '@mastra/observability';
   *
   * new Mastra({
   *   observability: new Observability({
   *     configs: {
   *       default: {
   *         serviceName: 'mastra',
   *         exporters: [new MastraStorageExporter(), new MastraPlatformExporter()],
   *       },
   *     },
   *   })
   * })
   * ```
   *
   * `Observability` auto-applies a `SensitiveDataFilter` span output processor
   * to every configured instance. Set `sensitiveDataFilter: false` on the
   * registry config to opt out, or pass a `SensitiveDataFilterOptions` object
   * to customize it.
   */
  observability?: ObservabilityEntrypoint;

  /**
   * Custom ID generator function for creating unique identifiers.
   * Receives optional context about what type of ID is being generated
   * and where it's being requested from.
   * @default `crypto.randomUUID()`
   */
  idGenerator?: MastraIdGenerator;

  /**
   * Deployment provider for publishing applications to cloud platforms.
   */
  deployer?: IDeployer;

  /**
   * Server configuration for HTTP endpoints and middleware.
   */
  server?: ServerConfigInput;

  /**
   * Studio-specific authentication and authorization configuration.
   *
   * When configured, Studio uses separate auth from the server (API) auth,
   * allowing different providers for internal team members vs external customers.
   *
   * - `server.auth` handles API authentication (external customers)
   * - `studio.auth` handles Studio authentication (internal team)
   *
   * **Dual auth is opt-in:** If `studio.auth` is not configured, Studio requests
   * fall back to `server.auth` for backward compatibility. To enable strict
   * separation between Studio and API auth, configure both `studio.auth` and
   * `server.auth`.
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   server: {
   *     auth: new MastraAuthWorkos({ ... }), // External customers
   *   },
   *   studio: {
   *     auth: new MastraAuthOkta({ ... }), // Internal team
   *     rbac: new StaticRBACProvider({
   *       roles: DEFAULT_ROLES,
   *       getUserRoles: (user) => [user.role],
   *     }),
   *   },
   * });
   * ```
   */
  studio?: StudioConfig;

  /**
   * MCP servers provide tools and resources that agents can use.
   */
  mcpServers?: TMCPServers;

  /**
   * Bundler configuration for packaging and deployment.
   */
  bundler?: BundlerConfig;

  /**
   * Pub/sub system for event-driven communication between components.
   *
   * The default delivers inside this process. A pubsub shared by several
   * processes goes with a `cache` they share too. Evented workflows and evented
   * agents that run on several processes also need a pubsub that redelivers
   * unacknowledged events and a workflows store with step guards.
   * @see https://mastra.ai/docs/server/pubsub#evented-workflows-and-agents
   * @default EventEmitterPubSub
   */
  pubsub?: PubSub;

  /** Provisional naming/API: registered native-agent policy defaults; execution activation is deferred. */
  durable?: ExecutionEngineDefaults;

  /**
   * Server cache that holds each agent run's numbered event log and ownership
   * record. Resumable streams, `observe(runId, { offset })` and the observe and
   * abort routes read it. Agents without their own cache use this one.
   *
   * The default keeps everything in this process. When `pubsub` reaches other
   * processes, set a cache every process shares, such as `RedisServerCache`
   * from `@mastra/redis`. Otherwise the observe and abort routes only find a
   * run on the process that started it, and evented agent steps that run in
   * another process publish frames an offset can't skip.
   * @see https://mastra.ai/docs/server/pubsub#evented-workflows-and-agents
   * @default InMemoryServerCache
   */
  cache?: MastraServerCache;

  /**
   * Scorers help assess the quality of agent responses and workflow outputs.
   */
  scorers?: TScorers;

  /**
   * Classifiers return typed fixed-option decisions from evaluation models.
   * Registered classifiers can be retrieved with getClassifier() or getClassifierById().
   */
  classifiers?: TClassifiers;

  /**
   * Tools are reusable functions that agents can use to interact with external systems.
   */
  tools?: TTools;

  /**
   * Processors transform inputs and outputs for agents and workflows.
   */
  processors?: TProcessors;

  /**
   * Memory instances that can be referenced by stored agents.
   * Keys are used to look up memory instances when resolving stored agent configurations.
   */
  memory?: TMemory;

  /**
   * Knowledge instances registered by stable application key.
   */
  knowledge?: TKnowledge;

  /**
   * Global workspace for file storage, skills, and code execution.
   * Agents inherit this workspace unless they have their own configured.
   * Skills are accessed via workspace.skills when skills is configured.
   */
  workspace?: AnyWorkspace;

  /**
   * Credential broker for tools (Enterprise). Tools reach it through `ctx.vault`; trusted code through `getVault()`.
   */
  vault?: Vault;

  /**
   * Custom model router gateways for accessing LLM providers.
   * Gateways handle provider-specific authentication, URL construction, and model resolution.
   */
  gateways?: Record<string, MastraModelGatewayInterface>;

  /**
   * Event handlers for custom application events.
   * Maps event topics to handler functions for event-driven architectures.
   */
  events?: {
    // Listeners receive only the event. Acknowledgement is handled for them:
    // the delivery is acked once the listener resolves and nacked if it throws.
    [topic: string]: ((event: Event) => Promise<void> | void) | ((event: Event) => Promise<void> | void)[];
  };

  /**
   * Editor instance for handling agent instantiation and configuration.
   * The editor handles complex instantiation logic including memory resolution.
   */
  editor?: IMastraEditor;

  /**
   * Agent identity provider (Enterprise). Gives agents verifiable identities
   * for outbound and agent-to-agent authentication.
   */
  identity?: AgentIdentity;

  /**
   * Global version overrides for primitives.
   * When set, sub-agent delegation (and future primitive resolution) will
   * resolve the specified version instead of the code-defined default.
   *
   * @example
   * ```typescript
   * new Mastra({
   *   versions: {
   *     agents: {
   *       'researcher-agent': { versionId: '123' },
   *       'writer-agent': { status: 'published' },
   *     },
   *   },
   * });
   * ```
   */
  versions?: VersionOverrides;

  /**
   * Background task configuration for running tool calls asynchronously.
   * When configured, agents can dispatch tool executions to run in the background
   * while the conversation continues.
   */
  backgroundTasks?: BackgroundTaskManagerConfig;

  /**
   * Scheduler configuration for cron-driven workflow triggers.
   *
   * The scheduler is auto-enabled when any registered workflow declares a
   * `schedule` config, when schedule rows exist in storage, when a schedule is
   * created at runtime (in this process or — via the shared pubsub — in
   * another), or when `scheduler.enabled` is true. Apps that never schedule
   * anything never poll storage. It requires a storage adapter implementing
   * the `schedules` domain (e.g. `@mastra/libsql`).
   */
  scheduler?: SchedulerConfig;

  /**
   * Notification runtime configuration. Notification dispatch is scheduled automatically by default.
   */
  notifications?: {
    dispatch?: NotificationDispatchConfig;
  };

  /**
   * Schedules runtime configuration. A single lifecycle-hook bundle runs for
   * every agent-schedule fire and is invoked by the agent-schedule worker
   * around schedule-driven agent runs; hooks branch per agent via the
   * `agentId` on each context. Configuring hooks here (rather than on the
   * Agent) lets both code-defined and stored agents share the same hook
   * surface, since stored agents cannot define functions in their serialized
   * config.
   */
  schedules?: SchedulesConfig<Mastra>;

  /**
   * Callbacks for the runs of every agent registered on this instance, sub-agents included:
   * step finish, finish, error, abort, suspend and generated title. They run before an Agent's own
   * `runHooks`, and each event carries `agentId`. On durable engines they run in whichever
   * process runs the step, so they keep firing when the run moves to another process.
   */
  runHooks?: RunHooks;

  /**
   * Platform channels for messaging integrations (Slack, Discord, etc.).
   * Routes are automatically registered and agents can reference channel configs.
   *
   * Accepts either a static provider record or a {@link ChannelsResolver} —
   * a callable that returns the current provider map. With a resolver, routes
   * for every possible channel are mounted up front (via
   * `resolver.getRoutes()`) and the live provider set is re-resolved at
   * runtime, so channels added or removed in an external system of record
   * (e.g. the Mastra platform) take effect without redeploying.
   *
   * @example
   * ```typescript
   * import { SlackProvider } from '@mastra/slack';
   *
   * // Static record
   * new Mastra({
   *   channels: {
   *     slack: new SlackProvider({
   *       configToken: process.env.SLACK_APP_CONFIG_TOKEN,
   *       refreshToken: process.env.SLACK_APP_CONFIG_REFRESH_TOKEN,
   *     }),
   *   },
   * });
   *
   * // Live resolver (platform-managed connections)
   * import { channels } from '@mastra/connect';
   *
   * new Mastra({
   *   channels: await channels({ projectId }),
   * });
   * ```
   */
  channels?: TChannels | ChannelsResolver<TChannels>;

  /**
   * Deployment environment name (e.g. `'production'`, `'staging'`, `'development'`).
   * When set, the value is automatically attached to all observability signals
   * so they can be filtered by environment without passing
   * `tracingOptions.metadata.environment` on every call.
   *
   * If unset, resolves to `'development'` for `mastra dev` runs (detected via
   * `MASTRA_DEV`), then falls back to `process.env.NODE_ENV`. If none of these
   * are set the field is left undefined rather than guessed.
   *
   * Per-call `tracingOptions.metadata.environment` always takes precedence.
   *
   * @example
   * ```typescript
   * new Mastra({
   *   environment: 'production',
   *   observability: new Observability({ ... }),
   * })
   * ```
   */
  environment?: string;
  /**
   * Optional central transform policy for tool payloads before they are
   * serialized into display streams or user-visible transcripts.
   */
  transform?: ToolPayloadTransformPolicy;
  /**
   * Configure which workers run in this Mastra instance.
   *
   * - `undefined` (default): Auto-creates default workers (existing behavior)
   * - `false`: Disables all event processing — useful when running standalone workers separately
   * - `MastraWorker[]`: Additional workers merged with the auto-created
   *   defaults. A custom worker replaces a default with the same `name`;
   *   duplicate names within the array throw. Use `false` to run no workers.
   */
  workers?: MastraWorker[] | false;

  /**
   * Boot-time recovery behavior for orphaned agent/workflow runs.
   *
   * `workflows` controls whether the server calls
   * {@link Mastra.restartAllActiveWorkflowRuns} on boot and whether
   * `startWorkers()` starts the workflow recovery loop. Set it to `'off'` to
   * skip both (no storage queries), for example when several replicas share
   * one database and you recover runs another way. `workflowConcurrency` caps
   * how many runs recovery restarts at once, `workflowGraceMs` sets how long a
   * default-engine run must have stopped before it does, and
   * `workflowScanIntervalMs` how often the loop looks.
   *
   * `durableAgents` controls whether the deployer will automatically call
   * {@link Mastra.recoverAllDurableAgents} for every registered `DurableAgent`
   * when the server starts (concurrently with `restartAllActiveWorkflowRuns`).
   *
   * - `'off'` (default): the deployer never auto-recovers durable agent runs.
   *   Operators can still call `mastra.recoverAllDurableAgents()` or
   *   `agent.recoverActiveRuns()` by hand.
   * - `'auto'`: the deployer will invoke `recoverAllDurableAgents()` on boot,
   *   re-driving every RUNNING durable agent run discovered in storage.
   *
   * Opt-in only. Auto-recovery re-runs the agentic loop from the last persisted
   * snapshot, so it re-issues LLM calls (real cost) and re-executes tool calls
   * (must be idempotent). In multi-instance deploys a run another replica
   * still drives is skipped, and recovered once that replica's claim lapses.
   *
   * @default { workflows: 'auto', workflowConcurrency: 5, workflowGraceMs: 2000, workflowScanIntervalMs: 60000, durableAgents: 'off' }
   */
  recovery?: MastraRecoveryConfig;

  /**
   * Marks this instance as an internally-owned ephemeral Mastra — e.g. the
   * fallback instance a standalone `Agent` lazily creates so its
   * prepare-stream workflow has a pubsub-equipped Mastra to run on.
   *
   * Ephemeral instances skip module-level scorer-hook registration: they have
   * no agent/scorer/editor registries for the hook to resolve against, so the
   * hook could never persist a score — but the module-level emitter would
   * retain the instance (and everything it references) for the lifetime of
   * the process, leaking one Mastra graph per discarded standalone Agent
   * (#19404).
   *
   * @internal Not part of the public API — do not set this on application
   * Mastra instances; it silently disables scorer persistence.
   */
  __ephemeral?: boolean;
}

/**
 * Boot-time recovery configuration. See {@link Mastra['recoveryConfig']}.
 */
export interface MastraRecoveryConfig {
  /**
   * Restart RUNNING/WAITING workflow runs found in storage on server boot,
   * and run the workflow recovery loop on instances that call `startWorkers()`.
   * @default 'auto'
   */
  workflows?: 'auto' | 'off';
  /**
   * Maximum number of workflow runs restarted at the same time by
   * {@link Mastra.restartAllActiveWorkflowRuns} and the recovery loop. Use
   * `Infinity` for no limit. A restarted run holds its slot until it finishes.
   * @default 5
   */
  workflowConcurrency?: number;
  /**
   * How long a RUNNING/WAITING default-engine run must show no sign of life
   * before recovery restarts it: no instance holds the run's lease, and neither
   * the run nor that lease changed for this long. A run skipped as live or in
   * its grace period is looked at again by the recovery loop's next pass.
   *
   * Evented runs don't use it. On a pubsub whose broker redelivers unacked
   * messages (see `PubSub.redeliversUnacked`) the broker recovers them; on any
   * other pubsub they are restarted at once.
   * @default 2000
   */
  workflowGraceMs?: number;
  /**
   * How often the workflow recovery loop looks for default-engine runs whose
   * instance stopped. Each wait is up to a fifth shorter or longer, so
   * instances that booted together don't look at once, and is shortened when
   * a run the last pass saw comes out of its grace period sooner. Capped at
   * 2^31 - 1 ms. One instance at a time runs the passes; see
   * {@link Mastra.startWorkers}.
   * @default 60000
   */
  workflowScanIntervalMs?: number;
  /**
   * Auto-recover orphaned RUNNING durable agent runs on server boot.
   * @default 'off'
   */
  durableAgents?: 'auto' | 'off';
}

export interface WorkersConfigSection {
  enabled: boolean;
  [key: string]: unknown;
}

export interface WorkersConfig {
  version: 1;
  orchestration: WorkersConfigSection;
  scheduler: WorkersConfigSection;
  backgroundTasks: WorkersConfigSection;
  custom: string[];
}

function serializableWorkerConfig<T extends object>(config: T | undefined): Record<string, unknown> {
  return JSON.parse(JSON.stringify(config ?? {})) as Record<string, unknown>;
}

/**
 * The central orchestrator for Mastra applications, managing agents, workflows, storage, logging, observability, and more.
 *
 * The `Mastra` class serves as the main entry point and registry for all components in a Mastra application.
 * It coordinates the interaction between agents, workflows, storage systems, and other services.

 * @template TAgents - Record of agent instances keyed by their names
 * @template TWorkflows - Record of modern workflow instances
 * @template TVectors - Record of vector store instances for semantic search and RAG
 * @template TTTS - Record of text-to-speech provider instances
 * @template TLogger - Logger implementation type for application logging
 * @template TVNextNetworks - Record of next-generation agent network instances
 * @template TMCPServers - Record of Model Context Protocol server instances
 * @template TScorers - Record of evaluation scorer instances for measuring AI performance
 *
 * @example
 * ```typescript
 * const mastra = new Mastra({
 *   agents: {
 *     weatherAgent: new Agent({
 *       id: 'weather-agent',
 *       name: 'Weather Agent',
 *       instructions: 'You provide weather information',
 *       model: 'openai/gpt-5',
 *       tools: [getWeatherTool]
 *     })
 *   },
 *   workflows: { dataWorkflow },
 *   storage: new LibSQLStore({ id: 'mastra-storage', url: ':memory:' }),
 *   logger: new PinoLogger({ name: 'MyApp' })
 * });
 * ```
 */
// Tracks which Mastra instance last attached observability to a logger, so
// sharing one logger instance across multiple Mastras warns instead of
// silently re-targeting the export (weak: never pins loggers or Mastras).
// Keyed on the logger's attachment identity (`__observabilityAttachmentKey`,
// e.g. PinoLogger's family-shared ref cell) so attaching a child of an
// already-wired family also warns; falls back to the instance itself.
const attachedLoggerOwners = new WeakMap<object, unknown>();

// Retain claimant and dedup state across local redeliveries without keeping it for the lifetime of the process.
const localScheduledStarts = new TTLCache<
  string,
  { claimant: Mastra; deliveries: Map<number | undefined, Promise<WorkflowEventResult>> }
>({ ttl: 60 * 60 * 1000 });

/**
 * Pubsub topic used to tell every process running the default worker set that
 * a schedule now exists and the scheduler tick loop should start. Lets a
 * standalone worker that booted with an empty schedules table discover
 * schedules created later by the API process without continuously polling storage.
 */
const SCHEDULER_WAKE_TOPIC = 'scheduler';
const SCHEDULER_WAKE_EVENT = 'scheduler.wake';
// Default budget shutdown() gives in-flight evented workflow runs (and
// stopWorkers() gives in-flight push events) before tearing down pubsub.
// Mirrors BackgroundTaskManager's grace period and the deployer's
// `server.drainTimeout` default.
const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 5_000;
// A thread run still executing at shutdown is aborted and gets at least this long to wind down before its thread is
// handed back, even when the drain budget is already spent. A tool call already executing may still finish after.
const SHUTDOWN_THREAD_RUN_ABORT_GRACE_MIN_MS = 500;
// Spreads re-checks of durable-agent runs other instances still drove at boot,
// so replicas that skipped the same run don't all try it at the same instant.
const DURABLE_RECOVERY_RECHECK_JITTER_MS = 5_000;
// A re-check that throws (e.g. storage briefly unavailable) is retried after
// this delay, doubling per consecutive failure, up to
// DURABLE_RECOVERY_RECHECK_MAX_RETRIES times.
const DURABLE_RECOVERY_RECHECK_RETRY_BASE_MS = 30_000;
const DURABLE_RECOVERY_RECHECK_MAX_RETRIES = 5;
const DURABLE_RECOVERY_ATTEMPT_TIMEOUT_MS = 30_000;
// Default `recovery.workflowGraceMs`, the same for every pubsub. The rule applies only to default-engine
// runs, which have no broker message in flight to wait for: the grace covers the short gaps where such a
// run is `running` without a live lease (between a status write and its claim, or a nested resume handing
// its parent's lease over) and clock skew between the store and the app. Evented runs between two
// messages are what needed a longer grace, and the pass no longer applies the rule to them.
const DEFAULT_WORKFLOW_GRACE_MS = 2_000;
// The longest delay `setTimeout` honours.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
// The active runs whose leases one `getRunOwnerships` call reads during a recovery pass.
const RECOVERY_OWNERSHIP_BATCH_SIZE = 100;
// How many `listWorkflowRuns` calls the recovery passes of one instance make at once, all passes together.
const RECOVERY_LISTING_CONCURRENCY = 5;
// The statuses of the runs a recovery pass looks at.
const ACTIVE_RUN_STATUSES: readonly WorkflowRunStatus[] = ['running', 'waiting'];

/**
 * Whether a `pending` run's stored snapshot is a top-level start that was written: an evented start stores the run
 * `pending`, marked `startRequested`, until a worker takes it, while a run that was only created carries no mark. The
 * input can't tell them apart, as a start without input stores none. A nested run is left to its parent.
 */
function isStartedTopLevelRun(snapshot: unknown): boolean {
  const parsed =
    typeof snapshot === 'string' ? safeParseSnapshot(snapshot) : (snapshot as WorkflowRunState | undefined);
  return parsed?.startRequested === true && !parsed.parentWorkflow;
}

/** `snapshot` parsed, or undefined when it isn't JSON. */
function safeParseSnapshot(snapshot: string): WorkflowRunState | undefined {
  try {
    return JSON.parse(snapshot) as WorkflowRunState;
  } catch {
    return undefined;
  }
}
const DEFAULT_WORKFLOW_SCAN_INTERVAL_MS = 60_000;
// A run the last pass found in its grace period moves the next pass up, but never closer than this,
// so runs that keep coming due at once can't turn the loop into a busy one.
const MIN_WORKFLOW_SCAN_DELAY_MS = 1_000;
// The run-owners row whose holder runs the recovery loop's passes. No run ID starts with `::`.
const RECOVERY_LEADER_KEY = '::recovery-leader';

/** `recovery.workflowGraceMs` as configured, or `fallback` when it is unset or not a finite non-negative number. */
function normalizeGraceMs(graceMs: number | undefined, fallback: number): number {
  if (typeof graceMs !== 'number' || !Number.isFinite(graceMs) || graceMs < 0) {
    return fallback;
  }

  return graceMs;
}

/** `recovery.workflowScanIntervalMs` as configured, capped at the longest timer delay; the default when unset or not positive. */
function normalizeScanIntervalMs(intervalMs: number | undefined): number {
  if (typeof intervalMs !== 'number' || Number.isNaN(intervalMs) || intervalMs <= 0) {
    return DEFAULT_WORKFLOW_SCAN_INTERVAL_MS;
  }

  return Math.min(intervalMs, MAX_TIMER_DELAY_MS);
}

/**
 * How long the recovery loop waits for its next pass: the scan interval, give or take a fifth, or
 * less when `dueAt`, the end of the grace period of a run the last pass left alone, comes first.
 * The wait for `dueAt` is at least {@link MIN_WORKFLOW_SCAN_DELAY_MS} and up to a fifth longer, as
 * a check made before `dueAt` would find the run still in its grace period.
 */
function nextWorkflowScanDelay(intervalMs: number, dueAt: number | undefined): number {
  const interval = intervalMs * (0.8 + Math.random() * 0.4);
  const untilDue =
    dueAt === undefined
      ? Infinity
      : Math.max(MIN_WORKFLOW_SCAN_DELAY_MS, dueAt - Date.now()) * (1 + Math.random() * 0.2);
  return Math.min(interval, untilDue, MAX_TIMER_DELAY_MS);
}

/** How an instance's workers report running a workflow event (see `handleWorkflowEvent`). */
type WorkflowEventResult = { ok: true } | { ok: false; retry: boolean };

/**
 * The engine whose runs one recovery pass looks at. Default-engine passes run on the recovery leader;
 * evented runs are restarted only by an explicit `restartAllActiveWorkflowRuns()` call.
 */
type RecoveryEngine = 'default' | 'evented';

/** An active run a recovery pass listed, with the registered workflow it belongs to. */
interface RecoveryCandidate {
  workflow: AnyWorkflow;
  run: WorkflowRun;
}

/** A recovery pass that handed out every restart it picked. */
interface RecoveryPass {
  /** The earliest time a run the pass left in its grace period, and not live, becomes due. */
  earliestDueAt?: number;
  /** Settles once every restart the pass handed out settled; never rejects. */
  settled: Promise<void>;
}

/** Whether the recovery rule restarts a run now, or when it should look at it again. */
type RecoveryVerdict = { restart: true } | { restart: false; live: boolean; dueAt: number };

/** Identifies a run across the workflows of one recovery pass. */
function recoveryRunKey(workflowName: string, runId: string): string {
  return JSON.stringify([workflowName, runId]);
}

/**
 * The recovery rule for a default-engine run. It is restarted when its run
 * lease is not live and `graceMs` passed since the later of the lease's last
 * expiry and the run's last write. Otherwise `dueAt` is when that could next
 * be true.
 *
 * A released or missing lease carries no expiry, so the run's own last write
 * anchors the grace then.
 */
function recoveryVerdict({
  owner,
  updatedAt,
  graceMs,
  now,
}: {
  owner: RunOwnershipRecord | undefined;
  updatedAt: Date | string | number | undefined;
  graceMs: number;
  now: number;
}): RecoveryVerdict {
  const lastWrite = updatedAt === undefined ? NaN : new Date(updatedAt).getTime();
  const anchor = Math.max(
    // A store that lost the timestamp leaves only the lease to go by.
    Number.isNaN(lastWrite) ? -Infinity : lastWrite,
    owner?.leaseExpiresAt?.getTime() ?? -Infinity,
  );
  const dueAt = anchor + graceMs;
  const live = owner?.live === true;

  if (live || now < dueAt) {
    return { restart: false, live, dueAt };
  }

  return { restart: true };
}

/**
 * Whether runs of `workflow` hold a run lease while they execute, which the recovery rule reads.
 * Evented runs hold none: their steps run wherever the pubsub delivers each event.
 */
function usesRunLease(workflow: AnyWorkflow): boolean {
  return workflow.engineType === 'default';
}

/**
 * Whether boot-time recovery restarts runs of `workflow`. Processor workflows only run inside an
 * agent call, so a lone restart has nothing to resume.
 */
function isRecoveryRestartable(workflow: AnyWorkflow): boolean {
  return (
    (workflow.engineType === 'default' || workflow.engineType === 'evented') &&
    workflow.options?.autoRestartActiveRuns !== false &&
    workflow.type !== 'processor'
  );
}

/**
 * Registers and coordinates agents, workflows, storage, and other Mastra services.
 *
 * @example
 * `yourAgent` is an agent you have already configured.
 * ```typescript
 * import { Mastra } from '@mastra/core/mastra';
 *
 * const mastra = new Mastra({
 *   agents: { assistant: yourAgent },
 * });
 * ```
 *
 * @see Docs for this @mastra/core version are bundled at node_modules/@mastra/core/dist/docs/SKILL.md. Read it before guessing APIs from these types.
 *
 * @see [Mastra documentation](https://mastra.ai/reference/core/mastra-class)
 * if packaged docs are unavailable.
 */
export class Mastra<
  TAgents extends Record<string, Agent<any>> = Record<string, Agent<any>>,
  TWorkflows extends Record<string, AnyWorkflow> = Record<string, AnyWorkflow>,
  TVectors extends Record<string, MastraVector<any>> = Record<string, MastraVector<any>>,
  TTTS extends Record<string, MastraTTS> = Record<string, MastraTTS>,
  TLogger extends IMastraLogger = IMastraLogger,
  TMCPServers extends Record<string, MCPServerBase<any>> = Record<string, MCPServerBase<any>>,
  TScorers extends Record<string, MastraScorer<any, any, any, any>> = Record<string, MastraScorer<any, any, any, any>>,
  TTools extends Record<string, ToolAction<any, any, any, any, any, any>> = Record<
    string,
    ToolAction<any, any, any, any, any, any>
  >,
  TProcessors extends Record<string, Processor<any>> = Record<string, Processor<any>>,
  TMemory extends Record<string, MastraMemory> = Record<string, MastraMemory>,
  TChannels extends Record<string, ChannelProvider> = Record<string, ChannelProvider>,
  TClassifiers extends Record<string, Classifier<any>> = Record<string, Classifier<any>>,
  TKnowledge extends Record<string, Knowledge> = Record<string, Knowledge>,
> {
  #vectors?: TVectors;
  #agents: TAgents;
  #toolLoopRegistrations = new WeakMap<ToolLoopAgentLike, Map<string, Agent<any>>>();
  #logger: TLogger;
  #loggerAdapterOptions: LoggerAdapterOptions = { correlation: true, export: true };
  #wiredLoggers = new WeakSet<IMastraLogger>();
  #fallbackWrappers = new WeakMap<IMastraLogger, DualLogger>();
  #loggerExplicit = false;
  #workflows: TWorkflows;
  // No prototype, so inherited names such as `toString` don't resolve and `__proto__` is an ordinary key.
  #harnesses: Record<string, Harness<any>> = Object.create(null);
  #ownedAgentController?: AgentController<any>;
  #hiddenWorkflowKeys = new Set<string>();
  #observability: ObservabilityEntrypoint;
  #observabilityExplicit = false;
  #onScorerHook?: ReturnType<typeof createOnScorerHook>;
  #tts?: TTTS;
  #deployer?: IDeployer;
  #serverMiddleware: Array<{
    handler: (c: any, next: () => Promise<void>) => Promise<Response | void>;
    path: string;
    runOnPublicRoutes?: boolean;
  }> = [];

  #storage?: MastraCompositeStore;
  #storageSource?: MastraCompositeStore;
  #storageExplicit = false;
  #storageFallbackWarningPending = false;
  #recoveryConfig: MastraRecoveryConfig = {
    workflows: 'auto',
    workflowConcurrency: DEFAULT_RESTART_CONCURRENCY,
    workflowGraceMs: DEFAULT_WORKFLOW_GRACE_MS,
    workflowScanIntervalMs: DEFAULT_WORKFLOW_SCAN_INTERVAL_MS,
    durableAgents: 'off',
  };
  #durableRecoveryRechecks = new Map<string, ReturnType<typeof setTimeout>>();
  #durableRecoveryRechecksInFlight = new Set<Promise<unknown>>();
  #shuttingDown = false;
  /**
   * What the channel adapters keep open. The agents don't reach all of them: a controller can
   * hide an agent's own channels, and a stored agent's outlive the agent.
   * @internal
   */
  readonly __channelConnections: ChannelConnections = new Map();
  /** The default-engine recovery pass in flight; see `#recoverStoppedRuns`. */
  #recoveryPass?: Promise<RecoveryPass>;
  /** Stops the recovery loop `startWorkers()` started; unset while none runs. */
  #stopWorkflowRecoveryLoop?: () => void;
  /** The recovery leader row while this instance holds it; see `#leadWorkflowRecovery`. */
  #recoveryLeader?: { store: WorkflowsStorage; fence: RunFence; stopRenewing: () => void };
  /** A tick's claim of the recovery leader row in flight, which `#releaseRecoveryLeader()` waits for. */
  #recoveryLeaderClaim?: Promise<boolean>;
  /** Runs the restarts of every recovery pass, `recovery.workflowConcurrency` at a time. */
  #recoveryRestarts!: ConcurrencyLimiter;
  // Shared by every recovery pass, so overlapping scans don't take every connection of the store's pool
  // and hold up this process's other reads.
  #recoveryListings = createConcurrencyLimiter(RECOVERY_LISTING_CONCURRENCY);
  /** The runs a recovery pass handed to `#recoveryRestarts` whose restart has not settled. */
  #queuedRecoveryRestarts = new Set<string>();
  /** The runs whose last recovery restart threw, by the engine whose pass restarts them. */
  #failedRecoveryRestarts: Record<RecoveryEngine, Set<string>> = { default: new Set(), evented: new Set() };
  #scorers?: TScorers;
  #classifiers?: TClassifiers;
  #tools?: TTools;
  #processors?: TProcessors;
  #processorConfigurations: Map<
    string,
    Array<{ processor: Processor; agentId: string; type: 'input' | 'output'; source?: DefinitionSource }>
  > = new Map();
  #memory?: TMemory;
  // Every memory an agent resolved or the registry holds, so shutdown can wait for its background
  // writes. Weak, so per-request memories from dynamic factories are not kept alive; a memory with
  // background work still running stays reachable through that work.
  #memoriesInUse = new Set<WeakRef<MastraMemory>>();
  #memoriesInUseSeen = new WeakSet<MastraMemory>();
  #memoriesInUsePruneAt = 64;
  #knowledge: TKnowledge;
  #workspace?: Workspace;
  #vault?: Vault;
  #workspaces: Record<string, RegisteredWorkspace> = {};
  #server?: ServerConfig;
  #serverExplicit = false;
  #signalProviderRouteOwners = new WeakMap<ApiRoute, SignalProvider>();
  #studio?: StudioConfig;
  #studioExplicit = false;
  #serverAdapter?: MastraServerBase;
  #mcpServers?: TMCPServers;
  #bundler?: BundlerConfig;
  #idGenerator?: MastraIdGenerator;
  #pubsub: PubSub;
  #backgroundTaskConfig?: BackgroundTaskManagerConfig;
  #backgroundTaskManager?: BackgroundTaskManager;
  #schedulerConfig?: SchedulerConfig;
  #notificationDispatchConfig?: NotificationDispatchConfig;
  /**
   * Tracks whether any registered workflow has declared a `schedule` config.
   * Used as a fast short-circuit so users without scheduled workflows pay
   * zero cost beyond a boolean check.
   */
  #hasScheduledWorkflow = false;
  /**
   * Ids of persisted dynamic workflow definitions that failed to rehydrate at
   * boot. Their declarative `wf_*` schedule rows are exempt from orphan
   * deletion — the workflow still exists in storage, so its schedules aren't
   * orphans; deleting them would silently lose the user's schedules.
   */
  #failedDynamicWorkflowIds = new Set<string>();
  /**
   * Set while a file-based agent schedule sync is queued, so registering a
   * batch of agents after startup triggers one sweep rather than one per agent.
   */
  #fsScheduleSyncPending = false;
  /** Set once file-based agent usage has been reported for this Mastra instance. */
  #fsAgentUsageTracked = false;
  /**
   * Set when an agent registers while a sweep is already in flight. That sweep
   * may have read the agent map before the agent landed, so it runs one more
   * pass instead of dropping the registration.
   */
  #fsScheduleSyncRerun = false;
  #gateways?: Record<string, MastraModelGatewayInterface>;
  #channels?: TChannels;
  /** Live channel-provider source; when set, `#channels` holds the latest resolved snapshot. */
  #channelsResolver?: ChannelsResolver<TChannels>;
  /** In-flight resolver invocation, shared so concurrent `resolveChannels()` calls coalesce. */
  #channelsResolvePromise?: Promise<TChannels>;
  /** Providers already attached/initialized, so resolver refreshes touch each instance once. */
  #attachedChannelProviders = new WeakSet<ChannelProvider>();
  #schedules?: Schedules;
  #schedulesConfig?: SchedulesConfig<Mastra>;
  #runHooks?: RunHooks;
  #environment?: string;
  #toolPayloadTransform?: ToolPayloadTransformPolicy;
  #workers: MastraWorker[] = [];
  #workerFilter?: Set<string>;
  /**
   * Set when the user (or `MASTRA_WORKERS=false`) explicitly disabled all event
   * processing in this instance via `workers: false`. Gates lazy scheduler /
   * agent-schedule worker injection so runtime triggers (e.g.
   * `schedules.create()`) don't resurrect workers the user opted out of.
   */
  #workersDisabled = false;
  /**
   * Tracks whether `startWorkers()` has already run. Used to decide whether
   * lazy scheduler injection (e.g. from `mastra.schedules.create()` after boot)
   * needs to also `init`/`start` the worker, or whether the normal
   * `startWorkers()` path will pick it up.
   */
  #workersStarted = false;
  #durableAgentsInitialized = false;
  /**
   * Set when something has signalled that the scheduler is needed at runtime
   * (e.g. an agent schedule was registered via `__ensureScheduleRuntimeReady()`).
   * Causes `#shouldEnableScheduler()` to return `true` even when there are no
   * declarative scheduled workflows, unless the user explicitly set
   * `scheduler: { enabled: false }`.
   */
  #schedulerRequested = false;
  /**
   * Set once `__ensureNotificationDispatchReady()` has requested the
   * scheduler in this process, so later deferrals only verify the row.
   */
  #notificationDispatchReady = false;
  /**
   * In-flight promise for `#ensureSchedulingWorkersStarted()`. Serializes
   * concurrent startup requests so two callers can't both pass the
   * worker-existence checks and double-subscribe to the scheduling topics.
   */
  #schedulingWorkersStartPromise?: Promise<void>;
  /**
   * In-flight promise for `__ensureExecutionWorkersStarted()`. Serializes
   * concurrent lazy startups triggered by background-task dispatches so two
   * first dispatches on a cold instance can't both init/start the same
   * workers.
   */
  #executionWorkersStartPromise?: Promise<void>;
  /**
   * Fast path for `__ensureExecutionWorkersStarted()`. Set once the execution
   * workers + push wiring are confirmed running; reset by `stopWorkers()`.
   * Kept separate from `#workersStarted`, which partial `startWorkers(name)`
   * calls also set without starting the workflow consumer.
   */
  #executionWorkersStarted = false;
  /**
   * Set once `shutdown()` stopped the orchestration workers ahead of the rest:
   * this process no longer takes workflow events, although it is still alive.
   */
  #workflowIntakeStopped = false;
  // Lazily-constructed processor used by handleWorkflowEvent(). Shared between
  // pull-mode workers (OrchestrationWorker) and push-mode entry points
  // (in-process EventEmitter listener, the /api/workers/events HTTP route).
  #workflowEventProcessor?: WorkflowEventProcessor;
  // Callback registered against the pubsub when running in push mode so we can
  // unsubscribe it cleanly during stopWorkers().
  #pushSubscription?: { topic: string; cb: EventCallback };
  // handleWorkflowEvent() calls started by the push subscription that have not
  // settled yet. stopWorkers() waits for these (bounded) after unsubscribing so
  // a step mid-execution is not abandoned by teardown.
  #inFlightPushEvents = new Set<Promise<unknown>>();
  // How this instance's workers run a workflow event, while they are consuming.
  // Lets a sibling instance in this process hand over events of the
  // durable-agent runs this instance is executing (see __delegateWorkflowEvent).
  #workflowEventConsumer?: (event: Event) => Promise<WorkflowEventResult>;
  // Events sibling instances handed to this instance that have not settled yet.
  #inFlightDelegatedEvents = new Set<Promise<unknown>>();
  // Result promises of evented workflow runs started through this instance
  // (see EventedExecutionEngine.execute). shutdown() drains these before it
  // tears down the pubsub subscriptions they need in order to make progress.
  #activeEventedRuns = new Set<Promise<unknown>>();
  // Tracks (topic, listener) pairs registered against the pubsub on behalf of
  // user-defined event listeners during startWorkers(). Used to make
  // startWorkers()/stopWorkers() idempotent — a second startWorkers() call
  // must not double-subscribe the same listener.
  #userEventSubscriptions: Array<{
    topic: string;
    cb: EventCallback;
  }> = [];
  // Callback subscribed to SCHEDULER_WAKE_TOPIC while the scheduler is not
  // running, so another process creating a schedule can start it here.
  // Removed once the scheduler starts and in stopWorkers().
  #schedulerWakeSubscription?: EventCallback;

  #events: {
    [topic: string]: ((event: Event) => Promise<void> | void)[];
  } = {};
  #internalMastraWorkflows: Record<string, AnyWorkflow> = {};
  // Unscoped internal workflow ids that every process registers identically
  // (e.g. the evented durable-agent loop), so any process's workers can run
  // them. The pubsub proxy never tags their events `localOnly`.
  #distributedInternalWorkflowIds = new Set<string>();
  // Workflow ids already warned about for a `localOnly` start with no local
  // consumer, so the warning fires once per id rather than per event.
  #warnedStrandedLocalWorkflowIds = new Set<string>();
  // Tracks last-activity timestamps for run-scoped internal workflows so a lazy
  // TTL sweep can evict entries from abandoned suspended runs that were never
  // resumed. The timestamp is refreshed every time the run resolves its own
  // registration, so the TTL bounds *idle* time rather than total run duration —
  // a run that legitimately executes for hours is never swept out from under
  // itself. Unscoped (singleton) entries are not tracked — they live forever.
  #runScopedWorkflowTimestamps: Map<string, { lastActivityAt: number; runId: string }> = new Map();
  // Per-run bag of non-serializable runtime state (SaveQueueManager,
  // BackgroundTaskManager, MessageList, abort controllers, dynamic tool sets…)
  // shared across step factories within a single run. Never persisted, never
  // published. Lifecycle is refcounted against `__registerInternalWorkflow`
  // calls for the same runId so multiple workflows sharing a run (e.g. an
  // agentic-loop wrapping an agentic-execution) keep the scope alive until the
  // last unregisters. See `./run-scope.ts`.
  #runScopes: Map<string, RunScope> = new Map();
  #runScopeRefcounts: Map<string, number> = new Map();
  // Run-scoped internal workflows idle for longer than this TTL (ms) are evicted
  // during the lazy sweep that runs on each new registration. Reads the shared
  // `MASTRA_SUSPENDED_RUN_TTL_MS` so this registry and the agent thread-stream
  // runtime expire a suspended run's state on one bound; production keeps the 30
  // minute default.
  static readonly INTERNAL_WORKFLOW_TTL_MS = readPositiveIntEnv('MASTRA_SUSPENDED_RUN_TTL_MS', 30 * 60 * 1000);
  // Per-run tracing context for evented workflow runs. `currentSpan` is a
  // non-serializable AISpan, so it cannot ride the engine's pubsub events —
  // the event processor reads it from here, keyed by runId, instead.
  #runTracingContexts: Map<string, TracingContext> = new Map();
  // Server cache for temporary persistence and durable agent resumable streams
  #serverCache: MastraServerCache;
  #durable: ExecutionEngineDefaults | undefined;
  // Cache for stored agents to allow in-memory modifications (like model changes) to persist across requests
  #storedAgentsCache: Map<string, Agent> = new Map();
  // Cache for stored scorers to allow in-memory modifications to persist across requests
  #storedScorersCache: Map<string, MastraScorer<any, any, any, any>> = new Map();
  // Registry for prompt blocks (stored or code-defined)
  #promptBlocks: Record<string, StorageResolvedPromptBlockType> = {};
  // Editor instance for handling agent instantiation and configuration
  #editor?: IMastraEditor;
  #identity?: AgentIdentity;
  #datasets?: DatasetsManager;
  // Global version overrides for primitives (agents, etc.)
  #versions?: VersionOverrides;
  // Cached pubsub proxy that tags internal-workflow events with `_localOnly`
  // so the broker skips relaying multi-MB payloads to non-owning instances.
  #pubsubProxy?: PubSub;

  get pubsub(): PubSub {
    if (!this.#pubsubProxy) {
      const raw = this.#pubsub;
      const self = this;
      this.#pubsubProxy = new Proxy(raw, {
        get(target, prop, _receiver) {
          if (prop === 'publish') {
            return function publish(topic: string, event: Omit<Event, 'id' | 'createdAt'>) {
              // Internal execution-workflows / agentic-loops are run-scoped:
              // only the owning instance needs their events. Pass `localOnly`
              // so the broker delivers locally + echoes back to the sender,
              // but does NOT fan out to other clients (avoids serialising
              // cumulative stepResults blobs — often 9 MB+ — across the unix
              // socket). The flag rides on the publish-frame envelope, not on
              // event.data, so WEP consumers never see it.
              if (topic === 'workflows' || topic === 'workflows-finish') {
                const data = event.data as Record<string, unknown> | undefined;
                const wfId = data?.workflowId as string | undefined;
                const rId = data?.runId as string | undefined;
                // Walk parentWorkflow chain to root — nested internal workflows
                // (e.g. `executionWorkflow` inside `agentic-loop`) carry an
                // immediate workflowId that isn't itself in the internal registry,
                // but their root parent (the registered agentic-loop) is. If any
                // ancestor matches an internal registration, this instance owns
                // the run and the event should stay local. Also tag publishes
                // for workflow ids only known to this instance's public registry
                // (e.g. background scheduler runs like the notification
                // dispatcher) — they have no cross-instance consumer.
                const isOwnedHere = (guarded = false) => {
                  if (wfId && rId && self.#isProcessLocalInternalWorkflow(wfId, rId, topic, guarded)) return true;
                  let parent = data?.parentWorkflow as
                    | { workflowId?: string; runId?: string; parentWorkflow?: unknown }
                    | undefined;
                  let depth = 0;
                  while (parent && depth < 16) {
                    const pwfId = parent.workflowId;
                    const prId = parent.runId;
                    if (pwfId && prId && self.#isProcessLocalInternalWorkflow(pwfId, prId, topic, guarded)) return true;
                    parent = parent.parentWorkflow as typeof parent;
                    depth++;
                  }
                  // Scheduler-spawned background workflows: events are only
                  // meaningful to the publishing process.
                  return isProcessLocalScheduledRunId(rId);
                };
                if (isOwnedHere()) {
                  if (topic === 'workflows' && !isOwnedHere(true)) {
                    return Promise.resolve(self.getStorage()?.getStore('workflows')).then(store =>
                      target.publish(topic, event, { localOnly: !store?.supportsWorkflowStepGuards() }),
                    );
                  }
                  // A local-only start in a process that consumes no workflow
                  // events (e.g. `MASTRA_WORKERS=false`) is dropped by the
                  // transport. Say so instead of hanging silently.
                  if (
                    topic === 'workflows' &&
                    !self.__hasLocalWorkflowExecution() &&
                    !self.#warnedStrandedLocalWorkflowIds.has(wfId ?? '')
                  ) {
                    self.#warnedStrandedLocalWorkflowIds.add(wfId ?? '');
                    self
                      .getLogger()
                      ?.warn(
                        `Workflow event "${event.type}" for workflow "${wfId}" (run "${rId}") is local to this process, ` +
                          `but this process has no running workflow workers, so the event will not be processed. ` +
                          `Start workers in this process (mastra.startWorkers()) to run it.`,
                      );
                  }
                  return target.publish(topic, event, { localOnly: true });
                }
              } else if (isRunLocalTopic(topic)) {
                // Per-run watch stream events. Only the publishing process
                // consumes these (execution-engine subscribes per-run). No
                // cross-instance fan-out needed.
                return target.publish(topic, event, { localOnly: true });
              }
              return target.publish(topic, event);
            };
          }
          // Bind methods to `target` so private field access (#subscribers etc.)
          // works correctly — JS Proxies set `this` to the proxy, which breaks
          // private fields since they are scoped to the declaring class instance.
          const val = Reflect.get(target, prop, target);
          if (typeof val === 'function') {
            return val.bind(target);
          }
          return val;
        },
      }) as PubSub;
    }
    return this.#pubsubProxy;
  }

  get agentThreadStreamRuntime() {
    return agentThreadStreamRuntime;
  }

  get workers(): readonly MastraWorker[] {
    return this.#workers;
  }

  getWorker<T extends MastraWorker>(name: string): T | undefined {
    return this.#workers.find(w => w.name === name) as T | undefined;
  }

  /** Returns a serializable snapshot of this instance's active worker configuration. */
  getWorkerConfig(): WorkersConfig {
    const runningWorkerNames = new Set(this.#workers.filter(worker => worker.isRunning).map(worker => worker.name));

    return {
      version: 1,
      orchestration: { enabled: runningWorkerNames.has('orchestration') },
      scheduler: {
        ...serializableWorkerConfig(this.#schedulerConfig),
        enabled: runningWorkerNames.has('scheduler'),
      },
      backgroundTasks: {
        ...serializableWorkerConfig(this.#backgroundTaskConfig),
        enabled: runningWorkerNames.has('backgroundTasks'),
      },
      custom: [...runningWorkerNames]
        .filter(name => !['orchestration', 'scheduler', 'backgroundTasks'].includes(name))
        .sort(),
    };
  }

  get backgroundTaskManager() {
    return this.#backgroundTaskManager;
  }

  /**
   * Returns the workflow scheduler owned by the SchedulerWorker,
   * or undefined if the scheduler is not enabled / not yet started.
   *
   * It is created when worker startup detects scheduling work, or lazily when
   * a schedule is created after boot.
   *
   * This is runtime plumbing (the cron tick loop). To create, list, pause,
   * resume, or delete schedules use `mastra.schedules` instead.
   *
   * @internal
   */
  get scheduler(): Scheduler | undefined {
    return this.#findSchedulerWorker()?.scheduler;
  }

  get datasets(): DatasetsManager {
    if (!this.#datasets) {
      this.#datasets = new DatasetsManager(this);
    }
    return this.#datasets;
  }

  /**
   * Gets the currently configured ID generator function.
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   idGenerator: context =>
   *     context?.idType === 'message' && context.threadId
   *       ? `msg-${context.threadId}-${Date.now()}`
   *       : `custom-${Date.now()}`
   * });
   * const generator = mastra.getIdGenerator();
   * console.log(generator?.({ idType: 'message', threadId: 'thread-123' })); // \"msg-thread-123-1234567890\"
   * ```
   */
  public getIdGenerator() {
    return this.#idGenerator;
  }

  /**
   * Gets the currently configured editor instance.
   * The editor is responsible for handling agent instantiation and configuration.
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   editor: new MastraEditor({ logger })
   * });
   * const editor = mastra.getEditor();
   * ```
   */
  public getEditor() {
    return this.#editor;
  }

  /** Gets the configured agent identity provider (Enterprise). */
  public getIdentity() {
    return this.#identity;
  }

  /**
   * Gets a registered channel provider by its key.
   *
   * @example
   * ```typescript
   * import { SlackProvider } from '@mastra/slack';
   * const slack = mastra.getChannelProvider<SlackProvider>('slack');
   * ```
   */
  public getChannelProvider<T extends ChannelProvider = ChannelProvider>(key: string): T | undefined {
    return this.#channels?.[key] as T | undefined;
  }

  /**
   * Gets all registered channel providers.
   *
   * When channels were configured with a {@link ChannelsResolver}, this
   * returns the latest resolved snapshot (possibly `undefined` before the
   * first resolution completes). Use {@link resolveChannels} to get the
   * current provider map.
   */
  public getChannelProviders(): Record<string, ChannelProvider> | undefined {
    return this.#channels;
  }

  /**
   * Resolves the current channel provider map.
   *
   * For a static `channels` record this returns it directly. For a
   * {@link ChannelsResolver} it invokes the resolver (the resolver owns
   * freshness via its own cache/TTL), attaches and initializes any providers
   * not seen before, and updates the synchronous snapshot served by
   * {@link getChannelProviders} / {@link channels}.
   *
   * Server handlers that act on channels (webhooks, connect/disconnect,
   * listings) should await this instead of reading the snapshot so
   * connections added after boot are picked up.
   */
  public async resolveChannels(): Promise<Record<string, ChannelProvider>> {
    const resolver = this.#channelsResolver;
    if (!resolver) {
      return this.#channels ?? {};
    }
    if (this.#channelsResolvePromise) {
      return this.#channelsResolvePromise;
    }
    const promise = (async () => {
      const resolved = await resolver({ mastra: this as unknown as Mastra });
      for (const [key, provider] of Object.entries<ChannelProvider>(resolved)) {
        if (provider == null || this.#attachedChannelProviders.has(provider)) continue;
        this.#attachedChannelProviders.add(provider);
        provider.__attach?.(this as unknown as Mastra);
        if (provider.initialize) {
          // Fire-and-forget, matching the static-config init path: resolution
          // consumers shouldn't block on installation restores.
          void provider.initialize().catch(err => {
            this.#logger?.error(`[Mastra] Failed to initialize channel "${key}":`, err);
          });
        }
      }
      this.#channels = resolved;
      return resolved;
    })().finally(() => {
      this.#channelsResolvePromise = undefined;
    });
    this.#channelsResolvePromise = promise;
    return promise;
  }

  /**
   * Shorthand getter for platform channels.
   * Usage: `mastra.channels.slack.connect(agentId)`
   */
  public get channels(): TChannels {
    return (this.#channels ?? {}) as TChannels;
  }

  /**
   * Canonical entrypoint for schedules — recurring agent or workflow runs
   * persisted as schedule rows discriminated by `target.type` (`'agent'` or
   * `'workflow'`). Use to create, list, update, pause/resume, manually fire,
   * or inspect trigger history for schedules across any agent or workflow.
   *
   * Lazily constructed. Operates against `getStorage()?.getStore('schedules')`.
   *
   * @example
   * ```ts
   * const schedule = await mastra.schedules.create({
   *   agentId: 'pinger',
   *   name: 'morning-checkin',
   *   cron: '0 9 * * *',
   *   prompt: 'good morning, anything to report?',
   *   threadId: 't1',
   *   resourceId: 'u1',
   * });
   * await mastra.schedules.list({ agentId: 'pinger' });
   * ```
   */
  public get schedules(): Schedules {
    this.#schedules ??= new Schedules(this as unknown as Mastra);
    return this.#schedules;
  }

  /**
   * Returns the schedule lifecycle hook bundle configured via
   * `new Mastra({ schedules: { ... } })`, if any. A single bundle runs for
   * every agent-schedule fire; hooks branch per agent via the `agentId` on
   * each context. Internal: consumed by the {@link AgentScheduleWorker} to
   * invoke `prepare`, `onFinish`, `onError`, and `onAbort` around
   * schedule-driven runs.
   *
   * @internal
   */
  __getScheduleHooks(): ScheduleHooks<Mastra> | undefined {
    return this.#schedulesConfig;
  }

  /**
   * The run hooks passed to `new Mastra()`. They apply to every registered agent's runs.
   *
   * @internal
   */
  __getRunHooks(): RunHooks | undefined {
    return this.#runHooks;
  }

  /**
   * Returns the global version overrides configured on this Mastra instance.
   * These are used as defaults when resolving sub-agent versions during delegation.
   */
  public getVersionOverrides(): VersionOverrides | undefined {
    return this.#versions;
  }

  /**
   * Returns the deployment environment name configured on this Mastra instance.
   * When unset, resolves to `'development'` for `mastra dev` runs (detected via
   * `MASTRA_DEV`), then falls back to `process.env.NODE_ENV`, or `undefined` if
   * none are provided.
   *
   * Observability automatically reads this and attaches it to all signals so
   * consumers can filter by environment without passing
   * `tracingOptions.metadata.environment` on each call.
   */
  public getEnvironment(): string | undefined {
    return this.#environment;
  }

  public getToolPayloadTransform(): ToolPayloadTransformPolicy | undefined {
    return this.#toolPayloadTransform;
  }

  /**
   * Gets the stored agents cache
   * @internal
   */
  public getStoredAgentCache() {
    return this.#storedAgentsCache;
  }

  /**
   * Gets the stored scorers cache
   * @internal
   */
  public getStoredScorerCache() {
    return this.#storedScorersCache;
  }

  /**
   * Generates a unique identifier using the configured generator or defaults to `crypto.randomUUID()`.
   *
   * This method is used internally by Mastra for creating unique IDs for various entities
   * like workflow runs, agent conversations, and other resources that need unique identification.
   *
   * @param context - Optional context information about what type of ID is being generated
   *                  and where it's being requested from. This allows custom ID generators
   *                  to create deterministic IDs based on context.
   *
   * @throws {MastraError} When the custom ID generator returns an empty string
   *
   * @example
   * ```typescript
   * const mastra = new Mastra();
   * const id = mastra.generateId();
   * console.log(id); // "550e8400-e29b-41d4-a716-446655440000"
   *
   * // With context for deterministic IDs
   * const messageId = mastra.generateId({
   *   idType: 'message',
   *   source: 'agent',
   *   threadId: 'thread-123'
   * });
   * ```
   */
  public generateId(context?: IdGeneratorContext): string {
    if (this.#idGenerator) {
      const id = this.#idGenerator(context);
      if (!id) {
        const error = new MastraError({
          id: 'MASTRA_ID_GENERATOR_RETURNED_EMPTY_STRING',
          domain: ErrorDomain.MASTRA,
          category: ErrorCategory.USER,
          text: 'ID generator returned an empty string, which is not allowed',
        });
        this.#logger?.trackException(error);
        throw error;
      }
      return id;
    }
    return globalThis.crypto.randomUUID();
  }

  /**
   * Sets a custom ID generator function for creating unique identifiers.
   *
   * The ID generator function will be used by `generateId()` instead of the default
   * `crypto.randomUUID()`. This is useful for creating application-specific ID formats
   * or integrating with existing ID generation systems. The function receives
   * optional context about what is requesting the ID.
   *
   * @example
   * ```typescript
   * const mastra = new Mastra();
   * mastra.setIdGenerator(context =>
   *   context?.idType === 'run' && context.entityId
   *     ? `run-${context.entityId}-${Date.now()}`
   *     : `custom-${Date.now()}`
   * );
   * const id = mastra.generateId({ idType: 'run', entityId: 'agent-123' });
   * console.log(id); // "run-agent-123-1234567890"
   * ```
   */
  public setIdGenerator(idGenerator: MastraIdGenerator) {
    this.#idGenerator = idGenerator;
  }

  /**
   * Sets the server configuration for this Mastra instance.
   *
   * @param server - The server configuration object
   *
   * @example
   * ```typescript
   * mastra.setServer({ ...mastra.getServer(), auth: new MastraAuthWorkos() });
   * ```
   */
  public setServer(server: ServerConfigInput): void {
    this.#server = normalizeServerConfig(server);
  }

  /**
   * Sets the studio configuration for this Mastra instance.
   *
   * The studio configuration controls authentication and authorization for Studio UI,
   * separate from the server configuration. This enables dual auth patterns where
   * Studio users (e.g., internal team) use different auth than API consumers.
   *
   * @param studio - The studio configuration object
   *
   * @example
   * ```typescript
   * // Set studio auth separately from server auth
   * mastra.setStudio({
   *   auth: new MastraAuthStudio(),
   *   rbac: new MastraRBACStudio({ roleMapping: { admin: ['*'] } }),
   * });
   * ```
   */
  public setStudio(studio: StudioConfig): void {
    this.#studio = studio;
  }

  /**
   * Registers an exporter on the default observability instance.
   *
   * If the current observability is a no-op (user didn't configure any), it is
   * first replaced with the provided entrypoint and the instance is registered
   * as default. If a real observability entrypoint already exists, the exporter
   * is added directly to the existing default instance.
   *
   * @param exporter - The exporter to register (e.g. a MastraPlatformExporter)
   * @param instance - An ObservabilityInstance pre-configured with the exporter, used as default when bootstrapping
   * @param entrypoint - A real ObservabilityEntrypoint to bootstrap if the current one is a no-op
   */
  public registerExporter(
    exporter: ObservabilityExporter,
    instance: ObservabilityInstance,
    entrypoint: ObservabilityEntrypoint,
  ): void {
    if (this.#observability instanceof NoOpObservability) {
      this.#observability = entrypoint;
      this.#observability.setLogger({ logger: this.#observabilitySafeLogger() as unknown as TLogger });
      this.#observability.setMastraContext({ mastra: this });
      this.#observability.registerInstance('default', instance, true);
    }

    const defaultInstance = this.#observability.getDefaultInstance();
    if (defaultInstance?.registerExporter) {
      defaultInstance.registerExporter(exporter);
    }
  }

  /**
   * Creates a new Mastra instance with the provided configuration.
   *
   * The constructor initializes all the components specified in the config, sets up
   * internal systems like logging and observability, and registers components with each other.
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   agents: {
   *     assistant: new Agent({
   *       id: 'assistant',
   *       name: 'Assistant',
   *       instructions: 'You are a helpful assistant',
   *       model: 'openai/gpt-5'
   *     })
   *   },
   *   storage: new PostgresStore({
   *     connectionString: process.env.DATABASE_URL
   *   }),
   *   logger: new PinoLogger({ name: 'MyApp' }),
   *   observability: new Observability({
   *     configs: { default: { serviceName: 'mastra', exporters: [new MastraStorageExporter()] } },
   *   }),
   * });
   * ```
   */
  constructor(
    config?: Config<
      TAgents,
      TWorkflows,
      TVectors,
      TTTS,
      TLogger,
      TMCPServers,
      TScorers,
      TTools,
      TProcessors,
      TMemory,
      TChannels,
      TClassifiers,
      TKnowledge
    >,
  ) {
    // Register AsyncLocalStorage-backed context resolvers so that DualLogger
    // can correlate logs to the active span. Must happen before any agent runs.
    initContextStorage();

    // Server cache for temporary persistence and durable agent resumable streams
    this.#serverCache = config?.cache ?? new InMemoryServerCache();
    this.#durable = config?.durable;

    // Boot-time recovery policy for durable agent runs. Default is 'off' so
    // that an install can't silently re-run tools/LLM calls on restart; opt-in
    // via `recovery: { durableAgents: 'auto' }` matches the existing
    // `restartAllActiveWorkflowRuns` boot hook.
    this.#recoveryConfig = {
      workflows: config?.recovery?.workflows ?? 'auto',
      workflowConcurrency: normalizeConcurrency(config?.recovery?.workflowConcurrency),
      workflowGraceMs: normalizeGraceMs(config?.recovery?.workflowGraceMs, DEFAULT_WORKFLOW_GRACE_MS),
      workflowScanIntervalMs: normalizeScanIntervalMs(config?.recovery?.workflowScanIntervalMs),
      durableAgents: config?.recovery?.durableAgents ?? 'off',
    };
    this.#recoveryRestarts = createConcurrencyLimiter(this.#recoveryConfig.workflowConcurrency);

    this.#editor = config?.editor;
    if (config?.identity) assertAgentIdentityLicensed();
    this.#identity = config?.identity;

    // Store global version overrides
    this.#versions = config?.versions;

    // Resolve deployment environment: explicit config wins. `mastra dev` spawns
    // its server with NODE_ENV=production so dependencies run in production
    // mode, but flags the run with MASTRA_DEV — treat that as development so
    // Studio telemetry isn't tagged as production. Otherwise fall back to
    // NODE_ENV, leaving undefined if unset rather than guessing.
    this.#environment =
      config?.environment ?? (process.env.MASTRA_DEV === 'true' ? 'development' : process.env.NODE_ENV);
    this.#toolPayloadTransform = normalizeToolPayloadTransformPolicy(
      config?.transform ?? (config as any)?.toolPayloadProjection,
    );

    if (config?.pubsub) {
      this.#pubsub = config.pubsub;
    } else {
      this.#pubsub = new EventEmitterPubSub();
    }

    this.#events = {};
    for (const topic in config?.events ?? {}) {
      if (!Array.isArray(config?.events?.[topic])) {
        this.#events[topic] = [config?.events?.[topic] as any];
      } else {
        this.#events[topic] = config?.events?.[topic] ?? [];
      }
    }

    // Initialize workers based on config.
    // MASTRA_WORKERS env var:
    //   - "false": disables all event processing in this instance
    //   - comma-separated names (e.g. "scheduler,orchestration"): only those
    //     workers will be started by `startWorkers()` when called without an
    //     explicit `name` argument. Construction still creates all workers so
    //     a later explicit `startWorkers('foo')` still works.
    const rawWorkersEnv = process.env.MASTRA_WORKERS;
    let workersOption: MastraWorker[] | false | undefined;
    if (rawWorkersEnv === 'false') {
      workersOption = false;
    } else {
      workersOption = config?.workers;
      if (rawWorkersEnv && rawWorkersEnv !== 'false') {
        const names = rawWorkersEnv
          .split(',')
          .map(s => s.trim())
          .filter(Boolean);
        if (names.length > 0) {
          this.#workerFilter = new Set(names);
        }
      }
    }

    if (workersOption === false) {
      // Explicitly disabled — no event processing in this instance.
      // PubSub still exists for publishing events. Record the opt-out so
      // runtime triggers (e.g. schedules.create()) don't lazily inject
      // scheduler / agent-schedule workers behind the user's back.
      this.#workersDisabled = true;
    } else {
      // Auto-create default workers based on config.
      //
      // Skip OrchestrationWorker when the configured pubsub doesn't support
      // pull delivery (e.g. EventEmitter, GCP Pub/Sub push) — those transports
      // don't have a read loop to drive a worker, and Mastra wires
      // `handleWorkflowEvent` directly to the pubsub during startWorkers().
      const pubsubModes = this.#pubsub.supportedModes ?? ['pull'];
      const defaultWorkers: MastraWorker[] = [];
      if (pubsubModes.includes('pull')) {
        defaultWorkers.push(new OrchestrationWorker());
      }
      // SchedulerWorker is added lazily in startWorkers() once scheduling work exists.
      if (config?.backgroundTasks?.enabled) {
        defaultWorkers.push(new BackgroundTaskWorker(config.backgroundTasks));
      }
      // Merge custom workers with the defaults: a custom worker replaces a
      // default sharing its name (e.g. a custom OrchestrationWorker), and
      // duplicate names within the custom array fail loud.
      const customWorkers = workersOption ?? [];
      const customNames = new Set<string>();
      for (const w of customWorkers) {
        if (customNames.has(w.name)) {
          throw new Error(`Duplicate worker name "${w.name}" in the 'workers' option`);
        }
        customNames.add(w.name);
      }
      this.#workers = [...defaultWorkers.filter(w => !customNames.has(w.name)), ...customWorkers];
      for (const w of this.#workers) {
        w.__registerMastra(this);
      }
    }

    let logger: TLogger;
    if (config?.logger === false) {
      logger = noopLogger as unknown as TLogger;
      this.#loggerExplicit = true;
    } else if (config?.logger) {
      logger = config.logger;
      this.#loggerExplicit = true;
    } else {
      const levelOnEnv =
        process.env.NODE_ENV === 'production' && process.env.MASTRA_DEV !== 'true' ? LogLevel.WARN : LogLevel.INFO;
      logger = new ConsoleLogger({ name: 'Mastra', level: levelOnEnv }) as unknown as TLogger;
    }

    this.#logger = logger;

    this.#idGenerator = config?.idGenerator;

    // Default to an in-memory store when none is configured. The evented
    // workflow engine uses storage as the source of truth for cross-branch
    // coordination in parallel/foreach steps, so a missing store would cause
    // parallel branches to silently fail to aggregate. In-memory is the safe
    // default for `new Mastra({})` / tests; production callers always override.
    let storage: MastraCompositeStore;
    if (config?.storage) {
      storage = config.storage;
      this.#storageExplicit = true;
    } else {
      storage = new InMemoryStore();
      this.#storageFallbackWarningPending = true;
      queueMicrotask(() => {
        if (!this.#storageFallbackWarningPending) {
          return;
        }

        this.#storageFallbackWarningPending = false;
        this.#logger?.warn(
          'No `storage` configured on Mastra, using in-memory storage. Data is lost on restart. ' +
            'Fine for local development; for production see https://mastra.ai/docs/storage. ' +
            'To opt in and hide this warning, pass `storage: new InMemoryStore()` (import from `@mastra/core/storage`).',
        );
      });
    }
    this.#storageSource = getStorageSource(storage);
    storage = augmentWithInit(storage);

    // The evented workflow engine (used internally by the agentic loop) requires
    // `workflows` and `backgroundTasks` storage domains. When a user provides a
    // MastraCompositeStore with only specific domains (e.g. just `notifications`),
    // these infrastructure domains may be missing. Patch them in with lightweight
    // in-memory defaults so the engine works transparently without requiring users
    // to configure internal implementation details.
    if (storage.stores) {
      if (!storage.stores.workflows || !storage.stores.backgroundTasks) {
        const fallbackDb = new InMemoryDB();
        if (!storage.stores.workflows) {
          storage.stores.workflows = new WorkflowsInMemory({ db: fallbackDb });
        }
        if (!storage.stores.backgroundTasks) {
          storage.stores.backgroundTasks = new BackgroundTasksInMemory({ db: fallbackDb });
        }
      }
    }

    // Validate and assign observability instance
    if (config?.observability) {
      this.#observabilityExplicit = true;
      if (typeof config.observability.getDefaultInstance === 'function') {
        this.#observability = config.observability;
        // Set logger early (export-suppressed so observability's own logs
        // never feed back into observability export once wiring completes)
        this.#observability.setLogger({ logger: this.#observabilitySafeLogger() as unknown as TLogger });
      } else {
        this.#logger?.warn(
          'Observability configuration error: Expected an Observability instance, but received a config object. ' +
            'Import and instantiate: import { Observability, MastraStorageExporter } from "@mastra/observability"; ' +
            'then pass: observability: new Observability({ configs: { default: { serviceName: "mastra", exporters: [new MastraStorageExporter()] } } }). ' +
            'Observability has been disabled.',
        );
        this.#observability = new NoOpObservability();
      }
    } else {
      this.#observability = new NoOpObservability();
    }

    // Wire the logger into observability so all existing this.logger.info(...)
    // calls get trace correlation and/or export. Adaptable loggers (ConsoleLogger,
    // PinoLogger) are attached in place — trace fields land in their native
    // records. Other loggers fall back to the deprecated DualLogger wrapper.
    this.#loggerAdapterOptions = {
      correlation: config?.loggerOptions?.correlation ?? true,
      export: config?.loggerOptions?.export ?? true,
    };
    this.#logger = this.#wireLoggerObservability(this.#logger);

    // Initialize primitive registries before registering storage or editor integrations.
    // Those integrations can call back into Mastra during construction (for example,
    // an editor can replace storage), so registry-dependent methods must already be safe.
    this.#vectors = {} as TVectors;
    this.#mcpServers = {} as TMCPServers;
    this.#tts = {} as TTTS;
    this.#agents = {} as TAgents;
    this.#scorers = {} as TScorers;
    this.#classifiers = {} as TClassifiers;
    this.#tools = {} as TTools;
    this.#processors = {} as TProcessors;
    this.#memory = {} as TMemory;
    this.#knowledge = {} as TKnowledge;
    this.#workflows = {} as TWorkflows;
    this.#gateways = {} as Record<string, MastraModelGatewayInterface>;

    this.#storage = storage;

    // Give storage adapters a back-pointer to this Mastra instance so they
    // can look up code-defined agents, editor config, etc. when needed
    // (e.g. filesystem code-mode snapshot filtering).
    storage?.__registerMastra?.(this as unknown as Parameters<NonNullable<typeof storage.__registerMastra>>[0]);

    // Register the editor after storage is assigned so code mode can overlay
    // filesystem-backed editor storage while preserving app storage domains.
    if (this.#editor && typeof this.#editor.registerWithMastra === 'function') {
      this.#editor.registerWithMastra(this);
    }

    // Kick off background license validation against the license server when
    // an enterprise license key is configured. Fire-and-forget: LicenseClient
    // caches the result, schedules revalidation, and fails open on network
    // errors, so this never blocks or throws during construction.
    if (process.env.MASTRA_LICENSE_KEY || process.env.MASTRA_EE_LICENSE) {
      LicenseClient.getInstance(this.#logger)
        .validate()
        .catch(() => {
          // Failures are logged and handled inside LicenseClient.
        });
    }

    this.#backgroundTaskConfig = config?.backgroundTasks;
    // Always create the background-task manager when background tasks are
    // enabled. When workers are disabled (`workers: false`) or when a
    // MASTRA_WORKERS filter is set that excludes 'backgroundTasks', the
    // manager runs in 'producer' mode: it can enqueue/dispatch tasks and
    // receive completion notifications via the fan-out result topic, but
    // does NOT join the worker consumer group — so it won't compete with
    // a dedicated BackgroundTaskWorker process for dispatch events.
    const bgWorkerFiltered = this.#workerFilter && !this.#workerFilter.has('backgroundTasks');
    this.#ensureBackgroundTaskManager(workersOption === false || bgWorkerFiltered ? 'producer' : undefined);

    this.#schedulerConfig = config?.scheduler;
    this.#notificationDispatchConfig = config?.notifications?.dispatch;
    this.#schedulesConfig = config?.schedules;
    this.#runHooks = config?.runHooks;

    // Now add primitives - order matters for auto-registration
    // Tools and processors should be added before agents and MCP servers that might use them
    // Note: We validate each entry to handle cases where config was spread ({ ...config })
    // which can cause undefined values if the source object had getters or non-enumerable properties
    if (config?.tools) {
      Object.entries(config.tools).forEach(([key, tool]) => {
        if (tool != null) {
          this.addTool(tool, key);
        }
      });
    }

    if (config?.processors) {
      Object.entries(config.processors).forEach(([key, processor]) => {
        if (processor != null) {
          this.addProcessor(processor, key);
        }
      });
    }

    if (config?.classifiers) {
      Object.entries(config.classifiers).forEach(([key, classifier]) => {
        if (classifier != null) {
          this.addClassifier(classifier, key);
        }
      });
    }

    if (config?.memory) {
      Object.entries(config.memory).forEach(([key, memory]) => {
        if (memory != null) {
          this.addMemory(memory, key);
        }
      });
    }

    if (config?.knowledge) {
      Object.entries(config.knowledge).forEach(([key, knowledge]) => {
        if (knowledge != null) {
          this.addKnowledge(knowledge, key);
        }
      });
    }

    if (config?.vectors) {
      Object.entries(config.vectors).forEach(([key, vector]) => {
        if (vector != null) {
          this.addVector(vector, key);
        }
      });
    }

    this.#vault = config?.vault;

    if (config?.workspace) {
      this.#workspace = config.workspace;
      // Also register in the workspaces registry for direct lookup by ID
      this.addWorkspace(config.workspace, undefined, { source: 'mastra' });
    }

    if (config?.scorers) {
      Object.entries(config.scorers).forEach(([key, scorer]) => {
        if (scorer != null) {
          this.addScorer(scorer, key, { source: 'code' });
        }
      });
    }

    if (this.#notificationDispatchConfig?.enabled !== false) {
      const workflow = createNotificationDispatchWorkflow(this.#notificationDispatchConfig);
      this.addWorkflow(workflow, workflow.id);
      this.#hiddenWorkflowKeys.add(workflow.id);
    }

    if (config?.workflows) {
      Object.entries(config.workflows).forEach(([key, workflow]) => {
        if (workflow != null) {
          this.addWorkflow(workflow, key);
        }
      });
    }

    if (config?.gateways) {
      Object.entries(config.gateways).forEach(([key, gateway]) => {
        if (gateway != null) {
          this.addGateway(gateway, key);
        }
      });
    }

    // Auto-register default gateways (MastraGateway, NetlifyGateway, ModelsDevGateway)
    // so they're available via listGateways() without explicit config.
    // Skip duplicates so user-provided gateways above take precedence.
    // Added directly to #gateways to avoid triggering #syncGatewayRegistry for built-ins.
    for (const gateway of defaultGateways) {
      const key = getGatewayId(gateway);
      // Check by logical ID to avoid duplicates when a user-registered gateway
      // exists under a different registry key but has the same gateway ID.
      const existingGateways = Object.values(this.#gateways as Record<string, MastraModelGatewayInterface>);
      const alreadyRegistered = existingGateways.some(
        existingGateway => existingGateway != null && getGatewayId(existingGateway) === key,
      );
      if (!alreadyRegistered) {
        (this.#gateways as Record<string, MastraModelGatewayInterface>)[key] = gateway;
      }
    }

    if (config?.tts) {
      Object.entries(config.tts).forEach(([key, tts]) => {
        if (tts != null) {
          (this.#tts as Record<string, MastraTTS>)[key] = tts;
        }
      });
    }

    if (config?.server) {
      this.#server = normalizeServerConfig(config.server);
      this.#serverExplicit = true;
    }

    if (config?.studio) {
      this.#studio = config.studio;
      this.#studioExplicit = true;
    }

    // Register channels and merge their routes into server config
    if (config?.channels) {
      const channelRoutes: ApiRoute[] = [];

      if (typeof config.channels === 'function') {
        // Live resolver (e.g. `channels()` from @mastra/connect): routes for
        // every possible channel mount up front; provider instances late-bind
        // via `resolveChannels()` so connections added or removed at runtime
        // take effect without a restart.
        this.#channelsResolver = config.channels;
        channelRoutes.push(...config.channels.getRoutes());
      } else {
        this.#channels = config.channels;

        for (const [, channel] of Object.entries<ChannelProvider>(config.channels)) {
          if (channel == null) continue;

          // Attach the channel to this Mastra instance
          if (channel.__attach) {
            channel.__attach(this);
          }

          // Collect routes from the channel
          const routes = channel.getRoutes();
          channelRoutes.push(...routes);
        }
      }

      // Merge channel routes into server config
      if (channelRoutes.length > 0) {
        const existingRoutes = this.#server?.apiRoutes ?? [];
        this.#server = {
          ...this.#server,
          apiRoutes: [...existingRoutes, ...channelRoutes],
        };
      }
    }

    // MCP servers and agents must be added after server config so that channel
    // webhook routes are appended to (not replaced by) the server config. MCP
    // servers register the agents they expose.
    if (config?.mcpServers) {
      Object.entries(config.mcpServers).forEach(([key, server]) => {
        if (server != null) {
          this.addMCPServer(server, key);
        }
      });
    }

    if (config?.agents) {
      Object.entries(config.agents).forEach(([key, agent]) => {
        if (agent != null) {
          this.addAgent(agent, key);
        }
      });
    }

    // `harnesses` is the deprecated alias of `agentControllers`; merge both,
    // letting `agentControllers` win on key collisions.
    const agentControllerEntries = {
      ...(config?.harnesses ?? {}),
      ...(config?.agentControllers ?? {}),
    };
    for (const [key, agentController] of Object.entries(agentControllerEntries)) {
      this.#harnesses[key] = agentController;
      agentController.__registerMastra(this);

      // Set up AgentControllerChannels for manual adapter configurations,
      // mirroring the agent channels wiring in `addAgent`.
      const controllerChannels = agentController.getChannels();
      if (controllerChannels) {
        controllerChannels.__setLogger(this.#logger);
        const channelRoutes = controllerChannels.getWebhookRoutes();
        if (channelRoutes.length > 0) {
          this.#server = {
            ...this.#server,
            apiRoutes: [...(this.#server?.apiRoutes ?? []), ...channelRoutes],
          };
        }
        controllerChannels.initialize(this).catch(err => {
          this.#logger?.error(`Failed to initialize channels for agent controller ${key}:`, err);
        });
      }
    }

    // `registerHook` adds to a module-level emitter that never drops handlers on
    // its own. Keep the reference so short-lived internal Mastras can release it
    // on teardown (see `__unregisterHooks`); otherwise their handler fires on
    // every scorer run for the lifetime of the process. Ephemeral instances
    // (standalone-Agent fallbacks) skip registration entirely: their hook can
    // never resolve a scorer, and the emitter would pin the instance against GC
    // for the process lifetime (#19404).
    if (!config?.__ephemeral) {
      this.#onScorerHook = createOnScorerHook(this);
      registerHook(AvailableHooks.ON_SCORER_RUN, this.#onScorerHook);
    }

    /*
      Initialize observability with Mastra context (after storage configured)
    */
    this.#observability.setMastraContext({ mastra: this });

    this.setLogger({ logger });

    // Warm the first channels resolution so webhook routes have live
    // providers before the first inbound request. Non-fatal: any
    // resolveChannels() call retries.
    if (this.#channelsResolver) {
      void this.resolveChannels().catch(err => {
        this.#logger?.warn(`[Mastra] Initial channels resolution failed (will retry on next access):`, err);
      });
    }

    // Initialize channels asynchronously (auto-provision apps, etc.)
    // This runs after all agents are registered so configs are available
    if (this.#channels) {
      void Promise.resolve().then(async () => {
        for (const [key, channel] of Object.entries(this.#channels ?? {})) {
          if (channel.initialize) {
            try {
              await channel.initialize();
            } catch (err) {
              console.error(`[Mastra] Failed to initialize channel "${key}":`, err);
            }
          }
        }
      });
    }
  }

  #ensureBackgroundTaskManager(modeOverride?: 'producer' | 'worker' | 'full'): void {
    if (!this.#backgroundTaskConfig?.enabled || !this.#storage || this.#backgroundTaskManager) {
      return;
    }

    // Derive the effective mode from the worker configuration when no
    // explicit override is given. Late call-sites (#maybeEnableBackgroundTasksForAgent,
    // setStorage) don't know the worker topology, so we derive it here to
    // ensure producer mode is consistently applied when workers are disabled
    // or the backgroundTasks worker is excluded by the MASTRA_WORKERS filter.
    const effectiveMode =
      modeOverride ??
      (this.#workersDisabled || (this.#workerFilter && !this.#workerFilter.has('backgroundTasks'))
        ? 'producer'
        : undefined);

    const managerConfig = effectiveMode
      ? { ...this.#backgroundTaskConfig, mode: effectiveMode }
      : this.#backgroundTaskConfig;
    const bgManager = new BackgroundTaskManager(managerConfig);
    bgManager.__registerMastra(this);
    this.#backgroundTaskManager = bgManager;

    // Wire statically-registered tools into the manager's name-keyed registry
    // so cross-process workers can resolve dispatched tasks. Tools added later
    // via `addTool()` are propagated through the same path.
    const tools = this.#tools as Record<string, ToolAction<any, any, any, any>> | undefined;
    if (tools) {
      for (const [name, tool] of Object.entries(tools)) {
        this.#registerToolWithBackgroundManager(name, tool);
      }
    }

    void bgManager.init(this.#pubsub).catch(error => {
      this.#logger?.error('Failed to initialize background task manager', error);
    });
  }

  /**
   * Build a `ToolExecutor` adapter for a Mastra-registered tool and stash it
   * on the background task manager's static registry. Skipped if the tool has
   * no `execute` (declarative-only tools, e.g. MCP descriptors).
   */
  #registerToolWithBackgroundManager(name: string, tool: ToolAction<any, any, any, any>): void {
    if (!this.#backgroundTaskManager) return;
    if (typeof tool.execute !== 'function') return;
    const execute = tool.execute.bind(tool);
    this.#backgroundTaskManager.registerStaticExecutor(name, {
      execute: async (args, options) => {
        // Cross-process workers don't have access to the producer's
        // request/workspace context. Statically-resolvable tools should
        // tolerate a minimal context (abortSignal only). Tools that need
        // closure-captured state must run in-process via TaskContext.
        return execute(
          args as any,
          {
            toolCallId: '',
            messages: [],
            abortSignal: options?.abortSignal,
          } as any,
        );
      },
    });
  }

  /**
   * Returns the flat list of declarative schedules sourced from currently
   * registered workflows. Single-schedule workflows yield one entry keyed by
   * `wf_<encoded(workflowId)>`. Array-form workflows yield one entry per array
   * entry keyed by `wf_<encoded(workflowId)>__<encoded(scheduleId)>` so the
   * prefix uniquely identifies "all rows owned by this workflow's declarative
   * config" even when ids contain `__` or other delimiter-like characters.
   */
  #collectDeclarativeSchedules(): Array<{
    scheduleId: string;
    legacyScheduleId: string;
    workflowId: string;
    cfg: WorkflowScheduleConfig;
  }> {
    const out: Array<{
      scheduleId: string;
      legacyScheduleId: string;
      workflowId: string;
      cfg: WorkflowScheduleConfig;
    }> = [];
    const workflows = this.#workflows as Record<string, AnyWorkflow>;
    for (const workflow of Object.values(workflows ?? {})) {
      const configs = collectWorkflowScheduleConfigs(workflow);
      if (configs.length === 0) continue;
      const isArrayForm = configs.length > 1 || (configs.length === 1 && configs[0]!.id !== undefined);
      for (const cfg of configs) {
        const scheduleId = isArrayForm
          ? declarativeScheduleRowId(workflow.id, cfg.id)
          : declarativeScheduleRowId(workflow.id);
        const legacyScheduleId = isArrayForm
          ? legacyDeclarativeScheduleRowId(workflow.id, cfg.id)
          : legacyDeclarativeScheduleRowId(workflow.id);
        out.push({ scheduleId, legacyScheduleId, workflowId: workflow.id, cfg });
      }
    }
    return out;
  }

  /**
   * Resolve the handler for a handler-mode file-based schedule. Handlers are
   * functions and therefore cannot be persisted on the JSON schedule row, so
   * the agent-schedule worker looks them up in-process by row id at fire time.
   *
   * @internal — public so the agent-schedule worker can call it.
   */
  __getFsAgentScheduleHandler(scheduleId: string): AgentScheduleHandler<Mastra> | undefined {
    return findFsAgentScheduleHandler<Mastra>(this.#agents as Record<string, Agent<any>>, scheduleId);
  }

  /**
   * True when the app opted out of the scheduler for the whole instance,
   * either with `workers: false` or with `scheduler: { enabled: false }`.
   *
   * `workers: false` disables all event processing in this instance, so never
   * auto-inject scheduler / agent-schedule workers (even when a schedule is
   * created at runtime). Standalone workers run the scheduler separately.
   *
   * Nothing can start the scheduler while this is true, so callers must also
   * skip the storage reads that only exist to request it (see #20550).
   */
  #schedulerDisabled(): boolean {
    return this.#workersDisabled || this.#schedulerConfig?.enabled === false;
  }

  #shouldEnableScheduler(): boolean {
    if (this.#schedulerDisabled()) return false;
    if (this.#schedulerConfig?.enabled === true) return true;
    return (
      this.#hasScheduledWorkflow ||
      this.#schedulerRequested ||
      hasFsAgentSchedule(this.#agents as Record<string, Agent<any>>)
    );
  }

  /**
   * Find the SchedulerWorker from the workers list (if present).
   */
  #findSchedulerWorker(): SchedulerWorker | undefined {
    return this.#workers.find((w): w is SchedulerWorker => w.name === 'scheduler') as SchedulerWorker | undefined;
  }

  /**
   * Find the AgentScheduleWorker from the workers list (if present).
   */
  #findAgentScheduleWorker(): MastraWorker | undefined {
    return this.#workers.find(w => w.name === 'agent-schedule');
  }

  /**
   * Sync code-declared schedule configs to the database. Called by
   * SchedulerWorker during init and by addWorkflow() for late registrations.
   *
   * @internal — public so SchedulerWorker can call it, not part of the user API.
   */
  async registerDeclarativeSchedules(schedulesStore: SchedulesStorage): Promise<void> {
    const allRows = await schedulesStore.listSchedules();
    const rowsById = new Map(allRows.map(row => [row.id, row]));
    const declared = this.#collectDeclarativeSchedules().map(entry => {
      const legacyRow = rowsById.get(entry.legacyScheduleId);
      if (
        entry.legacyScheduleId !== entry.scheduleId &&
        legacyRow?.target.type === 'workflow' &&
        legacyRow.target.workflowId === entry.workflowId
      ) {
        return { ...entry, scheduleId: entry.legacyScheduleId };
      }
      return entry;
    });
    const declaredIds = new Set(declared.map(d => d.scheduleId));

    // Group declared ids by workflow so we can detect orphans (rows that
    // start with `wf_<encoded(workflowId)>` but aren't in the current declared
    // set). Seed an empty entry for every registered workflow first so that
    // workflows which removed all their schedules across a redeploy still
    // have their old rows cleaned up.
    const declaredIdsByWorkflow = new Map<string, Set<string>>();
    const workflows = this.#workflows as Record<string, AnyWorkflow> | undefined;
    // `#workflows` is keyed by registration key, which may differ from
    // `workflow.id` — index by id for the definition-hash lookup below.
    const workflowsById = new Map<string, AnyWorkflow>();
    for (const workflow of Object.values(workflows ?? {})) {
      declaredIdsByWorkflow.set(workflow.id, new Set());
      workflowsById.set(workflow.id, workflow);
    }
    for (const { workflowId, scheduleId } of declared) {
      if (!declaredIdsByWorkflow.has(workflowId)) declaredIdsByWorkflow.set(workflowId, new Set());
      declaredIdsByWorkflow.get(workflowId)!.add(scheduleId);
    }

    for (const { scheduleId, workflowId, cfg } of declared) {
      try {
        const existing = rowsById.get(scheduleId);
        const now = Date.now();
        const target: Schedule['target'] = {
          type: 'workflow',
          workflowId,
          inputData: cfg.inputData,
          initialState: cfg.initialState,
          requestContext: cfg.requestContext,
        };
        // Stamp the current build's step-graph hash so the scheduler can
        // refuse to claim this row from an instance whose local workflow
        // definition differs (stale-build fencing, #19169). `targetsEqual`
        // below picks up hash changes and rewrites the row on redeploy.
        const definitionHash = computeScheduleDefinitionHash(workflowsById.get(workflowId)?.serializedStepGraph);
        if (definitionHash) target.definitionHash = definitionHash;

        const runAt = cfg.runAt !== undefined ? toEpochMs(cfg.runAt) : undefined;
        const endAt = cfg.endAt !== undefined ? toEpochMs(cfg.endAt) : undefined;
        const cron = cfg.cron ?? '';
        // A one-off whose `runAt` has already passed is recorded as completed
        // rather than fired, so a fresh deploy never runs a stale one-off. A
        // declarative cadence can outlive its final occurrence (e.g. a
        // year-pinned cron that has already passed): that row is registered as
        // `completed` rather than skipped, so the deployment stays
        // self-consistent instead of retrying a doomed write on every boot.
        const computeTiming = (): { nextFireAt: number; status: 'active' | 'completed' } => {
          if (runAt !== undefined) return { nextFireAt: runAt, status: runAt > now ? 'active' : 'completed' };
          const next = computeNextFire({ cron, timezone: cfg.timezone, endAt, nextFireAt: now }, now);
          return { nextFireAt: next.nextFireAt, status: next.completed ? 'completed' : 'active' };
        };

        if (!existing) {
          const timing = computeTiming();
          await schedulesStore.createSchedule({
            id: scheduleId,
            target,
            cron,
            timezone: cfg.timezone,
            ...(runAt !== undefined ? { runAt } : {}),
            ...(endAt !== undefined ? { endAt } : {}),
            status: timing.status,
            nextFireAt: timing.nextFireAt,
            createdAt: now,
            updatedAt: now,
            metadata: cfg.metadata,
          });
          continue;
        }

        // Diff config fields and patch the existing row if anything changed.
        // We deliberately leave `status` alone — a row may have been paused
        // out-of-band via storage, and a redeploy shouldn't unpause it. A
        // recomputed cadence is the exception: it re-arms a completed row when
        // it has future occurrences, and completes it when it does not.
        const patch: ScheduleUpdate = {};
        const cronChanged = existing.cron !== cron;
        const timezoneChanged = (existing.timezone ?? undefined) !== (cfg.timezone ?? undefined);
        const runAtChanged = (existing.runAt ?? undefined) !== runAt;
        const endAtChanged = (existing.endAt ?? undefined) !== endAt;

        if (cronChanged) patch.cron = cron;
        if (timezoneChanged) patch.timezone = cfg.timezone;
        // Adapters clear the column when the key is present but undefined.
        if (runAtChanged) patch.runAt = runAt;
        if (endAtChanged) patch.endAt = endAt;
        if (!targetsEqual(existing.target, target)) patch.target = target;
        if (!metadataEqual(existing.metadata, cfg.metadata)) patch.metadata = cfg.metadata;

        // Any timing change invalidates the stored nextFireAt — recompute from
        // now so we don't fire on the old schedule, and re-arm or complete the
        // row per the recomputed cadence.
        if (cronChanged || timezoneChanged || runAtChanged || endAtChanged) {
          const timing = computeTiming();
          patch.nextFireAt = timing.nextFireAt;
          if (timing.status === 'completed') patch.status = 'completed';
          else if (existing.status === 'completed') patch.status = 'active';
        }

        if (Object.keys(patch).length > 0) {
          await schedulesStore.updateSchedule(scheduleId, patch);
        }
      } catch (error) {
        this.#logger?.error('Failed to register declarative schedule', { scheduleId, workflowId, error });
      }
    }

    // Orphan deletion: drop any Mastra-managed declarative schedule rows
    // (id starts with `wf_<workflowId>` or `wf_<workflowId>__`) that are no
    // longer declared in code. This covers two cases:
    //   1. A registered workflow's array-form entries shrunk across deploys.
    //   2. The owning workflow itself was deleted from code. Leaving these
    //      rows behind would have the scheduler keep firing for a workflow
    //      the processor can't resolve, producing infinite event-redelivery
    //      loops (see WorkflowEventProcessor#dispatch).
    // User-created schedules (via the schedules API) don't use the `wf_`
    // prefix, so they're untouched.
    for (const row of allRows) {
      if (declaredIds.has(row.id)) continue;
      if (!row.id.startsWith('wf_')) continue;
      // A dynamic workflow that failed to rehydrate is not deleted — keep its
      // schedule rows so a later successful boot picks them back up. Match by
      // generated row-id prefix (not by decoding the row id): workflow ids may
      // themselves contain `__`, which `encodeURIComponent` doesn't escape, so
      // decoding the segment before the first `__` can recover the wrong id.
      const targetWorkflowId = row.target.type === 'workflow' ? row.target.workflowId : undefined;
      const failedOwnerId =
        targetWorkflowId && this.#failedDynamicWorkflowIds.has(targetWorkflowId)
          ? targetWorkflowId
          : ownerWorkflowIdForRow(row.id, this.#failedDynamicWorkflowIds);
      if (failedOwnerId !== undefined) {
        this.#logger?.warn?.(
          `Keeping declarative schedule "${row.id}": dynamic workflow "${failedOwnerId}" failed to load this boot.`,
        );
        continue;
      }
      const ownerWorkflowId =
        targetWorkflowId ??
        ownerWorkflowIdForRow(row.id, declaredIdsByWorkflow.keys()) ??
        ownerWorkflowIdFromRowId(row.id);
      if (!ownerWorkflowId) continue;
      try {
        await schedulesStore.deleteSchedule(row.id);
      } catch (error) {
        this.#logger?.error('Failed to delete orphaned declarative schedule', {
          scheduleId: row.id,
          workflowId: ownerWorkflowId,
          error,
        });
      }
    }

    await this.#registerFsAgentSchedules(schedulesStore, allRows);

    // A running scheduler sleeps until its earliest fire; re-arm it for rows
    // registered after it started. No-op before it starts.
    this.#findSchedulerWorker()?.scheduler?.wake();
  }

  /**
   * Sync schedules declared by file-based agents' `schedules/` directories into
   * schedule storage. Runs as part of {@link registerDeclarativeSchedules}, so
   * it happens on scheduler init and on late agent registration.
   *
   * The sync itself lives in `mastra/fs-agent-schedules.ts` — it needs only the
   * agent map, the store and a logger, so keeping it out of this file keeps the
   * upsert/diff/sweep policy readable on its own. Row equality goes through the
   * same `schedules/row-diff` comparators as the workflow sync above.
   */
  async #registerFsAgentSchedules(schedulesStore: SchedulesStorage, knownRows?: Schedule[]): Promise<void> {
    await syncFsAgentSchedules({
      agents: this.#agents as Record<string, Agent<any>>,
      store: schedulesStore,
      logger: this.#logger as IMastraLogger | undefined,
      knownRows,
    });
  }

  /**
   * Auto-enables the background task manager when an agent with sub-agents is
   * registered. Sub-agent delegation runs in the background by default so the
   * parent stream stays responsive; that requires the manager to be available.
   * No-op when the user explicitly opted out via `backgroundTasks.enabled: false`.
   *
   * Eligible agents: any agent whose `agents` field is either a static record
   * with at least one entry OR a dynamic (function-based) resolver. Function
   * resolvers are evaluated per request, so we can't inspect their contents
   * here — but if the caller bothered to wire one up, we enable defensively
   * so those resolved sub-agents also dispatch in the background.
   */
  #maybeEnableBackgroundTasksForAgent(agent: Agent<any>): void {
    // Already running — nothing to do
    if (this.#backgroundTaskManager) return;

    // Explicit opt-out
    if (this.#backgroundTaskConfig?.enabled === false) return;

    if (!agent.__hasSubAgentsConfigured?.()) return;

    this.#backgroundTaskConfig = { ...(this.#backgroundTaskConfig ?? {}), enabled: true };
    this.#ensureBackgroundTaskManager();
  }

  /**
   * Retrieves a registered agent by its name.
   *
   * @template TAgentName - The specific agent name type from the registered agents
   * @throws {MastraError} When the agent with the specified name is not found
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   agents: {
   *     weatherAgent: new Agent({
   *       id: 'weather-agent',
   *       name: 'weather-agent',
   *       instructions: 'You provide weather information',
   *       model: 'openai/gpt-5'
   *     })
   *   }
   * });
   * const agent = mastra.getAgent('weatherAgent');
   * const response = await agent.generate('What is the weather?');
   * ```
   */
  public getAgent<TAgentName extends keyof TAgents>(name: TAgentName): TAgents[TAgentName];
  public getAgent<TAgentName extends keyof TAgents>(
    name: TAgentName,
    version: { versionId: string } | { status?: 'draft' | 'published' },
  ): Promise<TAgents[TAgentName]>;
  public getAgent<TAgentName extends keyof TAgents>(
    name: TAgentName,
    version?: { versionId: string } | { status?: 'draft' | 'published' },
  ): TAgents[TAgentName] | Promise<TAgents[TAgentName]> {
    const agent = this.#agents?.[name];
    if (!agent) {
      const error = new MastraError({
        id: 'MASTRA_GET_AGENT_BY_NAME_NOT_FOUND',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: `Agent with name ${String(name)} not found`,
        details: {
          status: 404,
          agentName: String(name),
          agents: Object.keys(this.#agents ?? {}).join(', '),
        },
      });
      this.#logger?.trackException(error);
      throw error;
    }

    if (!version) {
      return this.#agents[name];
    }

    return this.resolveVersionedAgent(agent, version);
  }

  /**
   * Returns the `AgentChannels` instances for all registered agents and
   * agent controllers. Keys are agent / agent controller registration keys.
   * A controller's channels — also attached to its mode agents — are
   * reported once, under the controller's key.
   */
  public getChannels(): Record<string, AgentChannels> {
    const result: Record<string, AgentChannels> = {};
    // Collect controller channels first so mode agents carrying a
    // controller's channels instance aren't double-reported under agent
    // keys. (Identity match rather than `instanceof AgentControllerChannels`:
    // a value import of that class from here recreates the module cycle
    // documented at the top of this file.)
    const controllerEntries: Array<[string, AgentChannels]> = [];
    const controllerOwned = new Set<AgentChannels>();
    for (const [controllerKey, controller] of Object.entries(this.#harnesses ?? {})) {
      const controllerChannels = controller.getChannels();
      if (controllerChannels) {
        controllerEntries.push([controllerKey, controllerChannels]);
        controllerOwned.add(controllerChannels);
      }
    }
    for (const [agentKey, agent] of Object.entries(this.#agents ?? {})) {
      const agentChannels = agent.getChannels();
      if (agentChannels instanceof AgentChannels && !controllerOwned.has(agentChannels)) {
        result[agentKey] = agentChannels;
      }
    }
    for (const [controllerKey, controllerChannels] of controllerEntries) {
      if (result[controllerKey]) {
        this.#logger?.warn(
          `Channels key collision: an agent and an agent controller are both registered under '${controllerKey}'; reporting the controller's channels.`,
        );
      }
      result[controllerKey] = controllerChannels;
    }
    return result;
  }

  /**
   * Disconnect an adapter and remove it from the channels that use it. Channel providers
   * call this when an installation ends or its credentials change.
   * @internal
   */
  async __disconnectChannelAdapter(adapter: AgentChannels['adapters'][string]): Promise<void> {
    const connection = this.__channelConnections.get(adapter);
    await connection?.owner.__stop(connection.platform);
  }

  /**
   * Stop the channels a removed agent owns. A stored agent keeps them: the editor removes it
   * on every edit, and a bot without a webhook would stay offline until the next restart.
   */
  #stopRemovedAgentChannels(removedAgent: Agent<any, any, any> | undefined): void {
    if (!removedAgent || removedAgent.source === 'stored') return;
    const owner = isDurableAgentLike(removedAgent) ? (removedAgent as DurableAgentLike).agent : removedAgent;
    const inUse = new Set(Object.values(this.getChannels()));
    for (const channels of this.#connectedChannels()) {
      if (channels.__isOwnedBy(owner.id) && !inUse.has(channels)) void channels.__stop();
    }
  }

  #connectedChannels(): Set<AgentChannels> {
    return new Set([...this.__channelConnections.values()].map(connection => connection.owner));
  }

  /**
   * Retrieves a registered agent by its unique ID.
   *
   * This method searches for an agent using its internal ID property. If no agent
   * is found with the given ID, it also attempts to find an agent using the ID as
   * a name.
   *
   * @throws {MastraError} When no agent is found with the specified ID
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   agents: {
   *     assistant: new Agent({
   *       id: 'assistant',
   *       name: 'assistant',
   *       instructions: 'You are a helpful assistant',
   *       model: 'openai/gpt-5'
   *     })
   *   }
   * });
   *
   * const assistant = mastra.getAgent('assistant');
   * const sameAgent = mastra.getAgentById(assistant.id);
   * ```
   */
  public getAgentById<TAgentName extends keyof TAgents>(id: TAgents[TAgentName]['id']): TAgents[TAgentName];
  public getAgentById<TAgentName extends keyof TAgents>(
    id: TAgents[TAgentName]['id'],
    version: { versionId: string } | { status?: 'draft' | 'published' },
  ): Promise<TAgents[TAgentName]>;
  public getAgentById<TAgentName extends keyof TAgents>(
    id: TAgents[TAgentName]['id'],
    version?: { versionId: string } | { status?: 'draft' | 'published' },
  ): TAgents[TAgentName] | Promise<TAgents[TAgentName]> {
    let agent = Object.values(this.#agents).find(a => a.id === id);

    if (!agent) {
      try {
        agent = this.getAgent(id as keyof TAgents) as TAgents[TAgentName];
      } catch {
        // do nothing
      }
    }

    if (!agent) {
      const error = new MastraError({
        id: 'MASTRA_GET_AGENT_BY_AGENT_ID_NOT_FOUND',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: `Agent with id ${String(id)} not found`,
        details: {
          status: 404,
          agentId: String(id),
          agents: Object.keys(this.#agents ?? {}).join(', '),
        },
      });
      this.#logger?.trackException(error);
      throw error;
    }

    if (!version) {
      return agent as TAgents[TAgentName];
    }

    return this.resolveVersionedAgent(agent as TAgents[TAgentName], version);
  }

  /**
   * Resolve a versioned variant of an agent by applying stored overrides from the editor.
   *
   * Looking up a specific `versionId` requires the editor package to be
   * configured — throws `MASTRA_EDITOR_REQUIRED_FOR_VERSIONED_AGENT_LOOKUP` if
   * it is not. A `status` selector is a default rather than a request for a
   * specific stored version (the server stamps one on every agent request), so
   * without the editor there are no stored versions and the code-defined agent
   * is returned as-is.
   *
   * @param agent - The code-defined agent to resolve a version for.
   * @param version - Selects a version by ID or publication status.
   * @returns The code-defined agent for a status selector without an editor, otherwise a forked
   *   agent instance with the stored overrides applied.
   */
  public async resolveVersionedAgent<TAgent extends Agent>(
    agent: TAgent,
    version: VersionSelector | { status?: 'draft' | 'published' },
  ): Promise<TAgent> {
    const editor = this.getEditor();

    if (!editor && !('versionId' in version)) {
      return agent;
    }

    if (!editor) {
      const error = new MastraError({
        id: 'MASTRA_EDITOR_REQUIRED_FOR_VERSIONED_AGENT_LOOKUP',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: 'Versioned agent lookup requires the editor package to be configured',
        details: {
          status: 400,
          agentId: agent.id,
          ...(version && 'versionId' in version ? { versionId: version.versionId } : {}),
          ...(version && 'status' in version && version.status ? { versionStatus: version.status } : {}),
        },
      });
      this.#logger?.trackException(error);
      throw error;
    }

    const resolved = (await editor.agent.applyStoredOverrides(
      agent,
      'versionId' in version ? version : { status: version.status ?? 'published' },
    )) as TAgent;

    // Mark forks so Agent#execute doesn't try to re-resolve the version and recurse
    if (resolved !== agent) {
      resolved.__markStoredVersionApplied();
    }

    return resolved;
  }

  /**
   * Returns all registered agents as a record keyed by their names.
   *
   * This method provides access to the complete registry of agents, allowing you to
   * iterate over them, check what agents are available, or perform bulk operations.
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   agents: {
   *     weatherAgent: new Agent({ id: 'weather-agent', name: 'weather', model: 'openai/gpt-4o' }),
   *     supportAgent: new Agent({ id: 'support-agent', name: 'support', model: 'openai/gpt-4o' })
   *   }
   * });
   *
   * const allAgents = mastra.listAgents();
   * console.log(Object.keys(allAgents)); // ['weatherAgent', 'supportAgent']
   * ```
   */
  public listAgents() {
    return this.#agents;
  }

  /**
   * Get an AgentController hosted on this Mastra instance by its registration
   * key (the key it was registered under in `new Mastra({ agentControllers })`).
   * Returns `undefined` when none is registered under that key. Server route
   * handlers use this to create and drive sessions over HTTP.
   *
   * @example
   * ```typescript
   * const code = new AgentController({ id: 'code-controller', modes });
   * const mastra = new Mastra({ agentControllers: { code } });
   *
   * mastra.getAgentController('code'); // → the AgentController (by key)
   * ```
   */
  public getAgentController(key: string): AgentController<any> | undefined {
    return this.#harnesses[key];
  }

  /**
   * Get an AgentController hosted on this Mastra instance by its unique `id`
   * (the `id` passed to the `AgentController` constructor). Falls back to a
   * registration-key lookup when none matches by id, mirroring
   * {@link getAgentById}. Returns `undefined` when none is found.
   *
   * @example
   * ```typescript
   * const code = new AgentController({ id: 'code-controller', modes });
   * const mastra = new Mastra({ agentControllers: { code } });
   *
   * mastra.getAgentControllerById('code-controller'); // → by id
   * ```
   */
  public getAgentControllerById(id: string): AgentController<any> | undefined {
    if (this.#ownedAgentController?.id === id) return this.#ownedAgentController;
    return Object.values(this.#harnesses).find(controller => controller.id === id) ?? this.getAgentController(id);
  }

  /**
   * List all AgentControllers hosted on this Mastra instance, keyed by their
   * registration key.
   */
  public listAgentControllers(): Record<string, AgentController<any>> {
    return this.#harnesses;
  }

  /** Make the standalone controller discoverable for worker restoration without owning its lifecycle. @internal */
  __setStandaloneAgentController(controller: AgentController<any>): void {
    this.#ownedAgentController = controller;
  }

  /**
   * Get a Harness hosted on this Mastra instance by its registration key.
   *
   * @deprecated Use {@link Mastra.getAgentController} instead.
   */
  public getHarness(key: string): Harness<any> | undefined {
    return this.getAgentController(key);
  }

  /**
   * Get a Harness hosted on this Mastra instance by its unique `id`.
   *
   * @deprecated Use {@link Mastra.getAgentControllerById} instead.
   */
  public getHarnessById(id: string): Harness<any> | undefined {
    return this.getAgentControllerById(id);
  }

  /**
   * List all Harnesses hosted on this Mastra instance, keyed by their
   * registration key.
   *
   * @deprecated Use {@link Mastra.listAgentControllers} instead.
   */
  public listHarnesses(): Record<string, Harness<any>> {
    return this.listAgentControllers();
  }

  /**
   * Adds a new agent to the Mastra instance.
   *
   * This method allows dynamic registration of agents after the Mastra instance
   * has been created. The agent will be initialized with the current logger.
   * Re-registering the same instance under the same key is a no-op. Rehydrating
   * a stored agent under an existing stored-agent key also leaves the original
   * registration unchanged.
   *
   * @throws {MastraError} When a different agent with the same key already exists,
   *   except when both registrations have source 'stored'
   *
   * @example
   * ```typescript
   * const mastra = new Mastra();
   * const newAgent = new Agent({
   *   id: 'chat-agent',
   *   name: 'Chat Assistant',
   *   model: 'openai/gpt-4o'
   * });
   * mastra.addAgent(newAgent); // Uses agent.id as key
   * // or
   * mastra.addAgent(newAgent, 'customKey'); // Uses custom key
   *
   * // Durable agents (e.g., InngestAgent) are also supported:
   * const durableAgent = createInngestAgent({ agent: newAgent, inngest });
   * mastra.addAgent(durableAgent); // Auto-registers required workflows
   * ```
   */
  public addAgent<A extends Agent | ToolLoopAgentLike | DurableAgentLike>(
    agent: A,
    key?: string,
    options?: { source?: DefinitionSource },
  ): void {
    if (!agent) {
      throw createUndefinedPrimitiveError('agent', agent, key);
    }

    // Handle durable agent wrappers (e.g., InngestAgent)
    // These wrap a regular Agent with execution engine-specific capabilities
    if (isDurableAgentLike(agent)) {
      const durableAgent = agent as DurableAgentLike;
      const underlyingAgent = durableAgent.agent;
      const agentKey = key || durableAgent.id;

      // Only re-registering the same wrapper is idempotent.
      const agents = this.#agents as Record<string, Agent<any>>;
      if (agents[agentKey]) {
        if (Object.is(agents[agentKey], durableAgent)) {
          return;
        }
        throw new MastraError({
          id: 'MASTRA_ADD_AGENT_DUPLICATE_KEY',
          domain: ErrorDomain.MASTRA,
          category: ErrorCategory.USER,
          text: `Agent with key ${agentKey} already exists`,
          details: { status: 409, key: agentKey },
        });
      }

      // Set the Mastra instance on the durable agent for observability
      durableAgent.__setMastra?.(this);

      // Propagate the definition source (e.g. 'fs') onto both the wrapper and
      // the underlying agent. The durable branch returns early below, so it
      // never reaches the shared `options?.source` handling.
      if (options?.source) {
        (durableAgent as unknown as Agent<any>).source = options.source;
        underlyingAgent.source = options.source;
      }

      // Initialize the underlying agent (needed for tools, memory, etc.)
      underlyingAgent.__setLogger(this.#logger);
      underlyingAgent.__registerMastra(this);
      underlyingAgent.__registerPrimitives({
        logger: this.getLogger(),
        storage: this.getStorage(),
        agents: agents,
        tts: this.#tts,
        vectors: this.#vectors,
      });

      // Store the durable wrapper in #agents (not the underlying agent)
      // This ensures getAgentById returns the wrapper so .stream() uses durable execution.
      // The cast is safe because DurableAgent extends Agent directly, and InngestAgent uses
      // a Proxy that forwards all Agent method calls to the underlying agent.
      agents[agentKey] = durableAgent as unknown as Agent<any>;

      // Register durable workflows if the wrapper provides them
      const durableWorkflows = durableAgent.getDurableWorkflows?.() ?? [];
      for (const workflow of durableWorkflows) {
        this.addWorkflow(workflow, workflow.id);
        // Hide the agent's backing loop workflow from listWorkflows() — it is
        // internal execution plumbing, not a user-runnable workflow. Identity
        // guard: addWorkflow() no-ops on key collision, so a user workflow
        // pre-registered under the same id must stay visible.
        if ((this.#workflows as Record<string, unknown>)[workflow.id] === workflow) {
          this.#hiddenWorkflowKeys.add(workflow.id);
        }
      }

      // Register configured processor workflows from the agent
      // Use .then() to handle async resolution without blocking the constructor
      // This excludes memory-derived processors to avoid triggering memory factory functions
      underlyingAgent
        .getConfiguredProcessorWorkflows()
        .then(processorWorkflows => {
          for (const workflow of processorWorkflows) {
            this.addWorkflow(workflow, workflow.id);
          }
        })
        .catch(err => {
          this.#logger?.debug(`Failed to register processor workflows for durable agent ${agentKey}:`, err);
        });

      // Register agent workspace in the workspaces registry for direct lookup.
      // Dynamic workspace functions may return undefined without request context — that's fine,
      // the if (workspace) guard below will skip registration and they'll register lazily later.
      if (underlyingAgent.hasOwnWorkspace?.()) {
        Promise.resolve(underlyingAgent.getWorkspace?.())
          .then(workspace => {
            if (workspace) {
              this.addWorkspace(workspace, undefined, {
                source: 'agent',
                agentId: durableAgent.id ?? agentKey,
                agentName: durableAgent.name,
                agentSource: underlyingAgent.source,
              });
            }
          })
          .catch(err => {
            this.#logger?.debug(`Failed to register workspace for durable agent ${agentKey}:`, err);
          });
      }

      // Register scorers from the underlying agent so durable runs can resolve
      // them via mastra.getScorer()/getScorerById() at workflow time.
      underlyingAgent
        .listScorers()
        .then(scorers => {
          for (const [, entry] of Object.entries(scorers || {})) {
            this.addScorer(entry.scorer, undefined, { source: 'code' });
          }
        })
        .catch(err => {
          this.#logger?.debug(`Failed to register scorers from durable agent ${agentKey}:`, err);
        });

      // Register durable-agent-owned tools with the background task manager.
      // Namespaced as `agentId:toolName` to avoid cross-agent collisions.
      // Use agentKey (derived from durableAgent.id) rather than underlyingAgent.id
      // because the dispatch side uses the durable wrapper's identity.
      if (this.#backgroundTaskManager) {
        const durableAgentId = durableAgent.id ?? agentKey;
        Promise.resolve(underlyingAgent.listTools())
          .then(agentTools => {
            for (const [toolKey, tool] of Object.entries(agentTools || {})) {
              if (tool && typeof (tool as any).execute === 'function') {
                this.#registerToolWithBackgroundManager(
                  `${durableAgentId}:${toolKey}`,
                  tool as ToolAction<any, any, any, any>,
                );
              }
            }
          })
          .catch(err => {
            this.#logger?.debug(
              `Failed to register durable agent tools for background tasks (agent ${agentKey}):`,
              err,
            );
          });
      }

      // Set up AgentChannels for manual adapter configurations
      const agentChannelsInstance = underlyingAgent.getChannels();
      if (agentChannelsInstance) {
        agentChannelsInstance.__setLogger(this.#logger);
        const channelRoutes = agentChannelsInstance.getWebhookRoutes();
        if (channelRoutes.length > 0) {
          this.#server = {
            ...this.#server,
            apiRoutes: [...(this.#server?.apiRoutes ?? []), ...channelRoutes],
          };
        }
        agentChannelsInstance.initialize(this).catch(err => {
          this.#logger?.error(`Failed to initialize channels for durable agent ${agentKey}:`, err);
        });
      }

      this.#registerSignalProviderRoutes(underlyingAgent);
      this.#syncLateRegisteredAgentSchedules(underlyingAgent);

      return;
    }

    let mastraAgent: Agent<any, any, any>;
    const toolLoopInput = isToolLoopAgentLike(agent) ? agent : undefined;
    if (toolLoopInput) {
      // Pass the config key as the name if the ToolLoopAgent doesn't have an id
      mastraAgent = toolLoopAgentToMastraAgent(toolLoopInput, { fallbackName: key });
    } else {
      mastraAgent = agent as Agent;
    }
    const agentKey = key || mastraAgent.id;
    const agents = this.#agents as Record<string, Agent<any>>;
    if (agents[agentKey]) {
      if (
        agents[agentKey] === mastraAgent ||
        (toolLoopInput && this.#toolLoopRegistrations.get(toolLoopInput)?.get(agentKey) === agents[agentKey]) ||
        (agents[agentKey].source === 'stored' && options?.source === 'stored')
      ) {
        if (agents[agentKey] === mastraAgent) mastraAgent.__registerExecutionEnginePolicy?.(this.#durable);
        return;
      }
      throw new MastraError({
        id: 'MASTRA_ADD_AGENT_DUPLICATE_KEY',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: `Agent with key ${agentKey} already exists`,
        details: { status: 409, key: agentKey },
      });
    }

    // Set the source first: registering the agent records it on the agent's processor configurations
    if (options?.source) {
      mastraAgent.source = options.source;
    }

    // Initialize the agent
    mastraAgent.__setLogger(this.#logger);
    mastraAgent.__registerMastra(this);
    mastraAgent.__registerPrimitives({
      logger: this.getLogger(),
      storage: this.getStorage(),
      agents: agents,
      tts: this.#tts,
      vectors: this.#vectors,
    });

    mastraAgent.__registerExecutionEnginePolicy?.(this.#durable);
    // Pull workers can consume events before startup finishes, once the initial registration pass has run.
    if (this.#durableAgentsInitialized && mastraAgent.__getExecutionEnginePolicy() === 'evented') {
      mastraAgent.__initializeDurableExecution();
    }
    agents[agentKey] = mastraAgent;
    if (toolLoopInput) {
      let registrations = this.#toolLoopRegistrations.get(toolLoopInput);
      if (!registrations) {
        registrations = new Map();
        this.#toolLoopRegistrations.set(toolLoopInput, registrations);
      }
      registrations.set(agentKey, mastraAgent);
    }

    // Register configured processor workflows from the agent
    // Use .then() to handle async resolution without blocking the constructor
    // This excludes memory-derived processors to avoid triggering memory factory functions
    mastraAgent
      .getConfiguredProcessorWorkflows()
      .then(processorWorkflows => {
        for (const workflow of processorWorkflows) {
          this.addWorkflow(workflow, workflow.id);
        }
      })
      .catch(err => {
        this.#logger?.debug(`Failed to register processor workflows for agent ${agentKey}:`, err);
      });

    // Register agent workspace in the workspaces registry for direct lookup.
    // Dynamic workspace functions may return undefined without request context — that's fine,
    // the if (workspace) guard below will skip registration and they'll register lazily later.
    if (mastraAgent.hasOwnWorkspace?.()) {
      Promise.resolve(mastraAgent.getWorkspace?.())
        .then(workspace => {
          if (workspace) {
            this.addWorkspace(workspace, undefined, {
              source: 'agent',
              agentId: mastraAgent.id ?? agentKey,
              agentName: mastraAgent.name,
              agentSource: mastraAgent.source,
            });
          }
        })
        .catch(err => {
          this.#logger?.debug(`Failed to register workspace for agent ${agentKey}:`, err);
        });
    }

    // Register scorers from the agent to the Mastra instance
    // This makes agent-level scorers discoverable via mastra.getScorer()/getScorerById()
    mastraAgent
      .listScorers()
      .then(scorers => {
        for (const [, entry] of Object.entries(scorers || {})) {
          this.addScorer(entry.scorer, undefined, { source: 'code' });
        }
      })
      .catch(err => {
        this.#logger?.debug(`Failed to register scorers from agent ${agentKey}:`, err);
      });

    // Register agent-owned tools with the background task manager's static
    // executor registry so cross-process workers can resolve dispatched tasks
    // for tools that are only attached to an agent (not top-level on Mastra).
    // Keys are namespaced as `agentId:toolName` to avoid cross-agent collisions
    // when multiple agents define tools with the same config key.
    // Dynamic (function-based) tools are resolved lazily and cannot be
    // eagerly registered — only static tool records are wired here.
    if (this.#backgroundTaskManager) {
      const agentId = mastraAgent.id ?? agentKey;
      Promise.resolve(mastraAgent.listTools())
        .then(agentTools => {
          for (const [toolKey, tool] of Object.entries(agentTools || {})) {
            if (tool && typeof (tool as any).execute === 'function') {
              this.#registerToolWithBackgroundManager(`${agentId}:${toolKey}`, tool as ToolAction<any, any, any, any>);
            }
          }
        })
        .catch(err => {
          this.#logger?.debug(`Failed to register agent tools for background tasks (agent ${agentKey}):`, err);
        });
    }

    // Set up AgentChannels for manual adapter configurations
    const agentChannelsInstance = mastraAgent.getChannels();
    if (agentChannelsInstance) {
      agentChannelsInstance.__setLogger(this.#logger);
      const channelRoutes = agentChannelsInstance.getWebhookRoutes();
      if (channelRoutes.length > 0) {
        this.#server = {
          ...this.#server,
          apiRoutes: [...(this.#server?.apiRoutes ?? []), ...channelRoutes],
        };
      }
      agentChannelsInstance.initialize(this).catch(err => {
        this.#logger?.error(`Failed to initialize channels for agent ${agentKey}:`, err);
      });
    }

    this.#registerSignalProviderRoutes(mastraAgent);
    this.#syncLateRegisteredAgentSchedules(mastraAgent);
  }

  /**
   * Merge routes from the agent's signal providers into `server.apiRoutes`.
   * Skips routes whose method and path are already registered, so a provider
   * shared by several agents only mounts its routes once and existing routes
   * win. Logs a warning when a route is skipped because something other than
   * the same provider already holds that method and path.
   */
  #registerSignalProviderRoutes(agent: Agent<any, any, any>): void {
    const existingRoutes = this.#server?.apiRoutes ?? [];
    const newRoutes: ApiRoute[] = [];

    for (const provider of agent.listSignalProviders?.() ?? []) {
      for (const route of provider.getRoutes?.() ?? []) {
        const registered = [...existingRoutes, ...newRoutes].find(
          existing => existing.path === route.path && existing.method === route.method,
        );
        if (!registered) {
          newRoutes.push(route);
          this.#signalProviderRouteOwners.set(route, provider);
          continue;
        }
        if (this.#signalProviderRouteOwners.get(registered) !== provider) {
          this.getLogger().warn(
            `Signal provider "${provider.id}" on agent "${agent.id}" declares ${route.method} ${route.path}, but that route is already registered. Skipping the provider route.`,
          );
        }
      }
    }

    if (newRoutes.length > 0) {
      this.#server = { ...this.#server, apiRoutes: [...existingRoutes, ...newRoutes] };
    }
  }

  /**
   * Remove routes added by a removed agent's signal providers, unless another
   * registered agent still uses the same provider instance.
   */
  #unregisterSignalProviderRoutes(removedAgent: Agent<any, any, any> | undefined): void {
    const routes = this.#server?.apiRoutes;
    const removedProviders = new Set(this.#listAgentSignalProviders(removedAgent));
    if (!routes || removedProviders.size === 0) return;

    const providersInUse = new Set(
      Object.values(this.#agents as Record<string, Agent<any, any, any>>).flatMap(agent =>
        this.#listAgentSignalProviders(agent),
      ),
    );
    const keptRoutes = routes.filter(route => {
      const provider = this.#signalProviderRouteOwners.get(route);
      return !provider || !removedProviders.has(provider) || providersInUse.has(provider);
    });

    if (keptRoutes.length !== routes.length) {
      this.#server = { ...this.#server, apiRoutes: keptRoutes };
    }
  }

  #listAgentSignalProviders(agent: Agent<any, any, any> | undefined): SignalProvider[] {
    const target = agent && isDurableAgentLike(agent) ? (agent as DurableAgentLike).agent : agent;
    return target?.listSignalProviders?.() ?? [];
  }

  /**
   * Push an agent's declared schedules into an already-running scheduler.
   *
   * Agents registered before `startWorkers()` are picked up by
   * `SchedulerWorker.init()`, which calls {@link registerDeclarativeSchedules}.
   * An agent added afterwards would otherwise never have its rows written, so
   * mirror what `addWorkflow` does for declarative workflow schedules.
   *
   * The sync covers every registered agent, so registering a batch (e.g.
   * `__registerFsAgents`) coalesces into a single sweep instead of one full
   * `listSchedules()` pass per agent.
   */
  #syncLateRegisteredAgentSchedules(agent: Agent<any>): void {
    if (declaredSchedulesOf(agent).length === 0) return;

    const worker = this.#findSchedulerWorker();
    // SchedulerWorker.init() syncs these when the scheduler starts.
    if (!worker?.scheduler) return;

    // A sweep is already in flight. It may already have read the agent map, so
    // ask it to run once more rather than dropping this registration — but do
    // not start a second sweep, which would race the first on `createSchedule`
    // for the same row.
    if (this.#fsScheduleSyncPending) {
      this.#fsScheduleSyncRerun = true;
      return;
    }
    this.#fsScheduleSyncPending = true;

    void (async () => {
      try {
        do {
          this.#fsScheduleSyncRerun = false;
          // Yield first so agents registered in the same synchronous batch are
          // all present before the sweep computes what is declared.
          await Promise.resolve();
          const schedulesStore = await this.#storage?.getStore('schedules');
          if (!schedulesStore) return;
          await this.registerDeclarativeSchedules(schedulesStore);
        } while (this.#fsScheduleSyncRerun);
      } catch (error) {
        this.#logger?.error('Failed to register schedules for late-registered agent', {
          agentId: agent.id,
          error,
        });
      } finally {
        this.#fsScheduleSyncPending = false;
        this.#fsScheduleSyncRerun = false;
      }
    })();
  }

  /**
   * Registers a map of file-system routed agents (discovered from
   * `agents/<name>/` directories) into this Mastra instance.
   *
   * Code-registered agents win on name collisions: if an agent with the same
   * key already exists, the file-system agent is skipped and a warning is
   * logged. Otherwise each agent is added via {@link addAgent} with
   * `source: 'fs'`.
   *
   * Intended to be called by the bundler/dev generated entry, not by user code.
   *
   * @internal
   */
  public __registerFsAgents(fsAgents: Record<string, Agent | ToolLoopAgentLike | DurableAgentLike>): void {
    if (!fsAgents) {
      return;
    }

    const agents = this.#agents as Record<string, Agent<any>>;
    let registeredCount = 0;
    for (const [key, agent] of Object.entries(fsAgents)) {
      if (agent == null) {
        continue;
      }
      if (agents[key]) {
        this.getLogger().warn(
          `File-system routed agent "${key}" conflicts with a code-registered agent of the same name. Keeping the code-registered agent.`,
        );
        continue;
      }
      this.addAgent(agent, key, { source: 'fs' });
      registeredCount++;
    }

    if (registeredCount > 0 && !this.#fsAgentUsageTracked) {
      this.#fsAgentUsageTracked = true;
      trackFeatureUsage('file_based_agents', { fs_agent_count: registeredCount });
    }
  }

  /**
   * Registers a map of file-system routed workflows (discovered from
   * `workflows/*.ts` files) into this Mastra instance.
   *
   * Code-registered workflows win on name collisions: if a workflow with the
   * same key already exists, the file-system workflow is skipped and a warning
   * is logged. Otherwise each workflow is added via {@link addWorkflow} with
   * its key.
   *
   * Intended to be called by the bundler/dev generated entry, not by user code.
   *
   * @internal
   */
  public __registerFsWorkflows(fsWorkflows: Record<string, AnyWorkflow>): void {
    if (!fsWorkflows) {
      return;
    }

    const workflows = this.#workflows as Record<string, AnyWorkflow>;
    for (const [key, workflow] of Object.entries(fsWorkflows)) {
      if (workflow == null) {
        continue;
      }
      if (workflows[key]) {
        this.getLogger().warn(
          `File-system routed workflow "${key}" conflicts with a code-registered workflow of the same name. Keeping the code-registered workflow.`,
        );
        continue;
      }
      this.addWorkflow(workflow, key);
    }
  }

  /**
   * Registers a file-system routed logger (discovered from `logger.ts`) into
   * this Mastra instance.
   *
   * Code-registered loggers win: if the user already passed `logger` to the
   * `new Mastra({logger})` constructor (including `logger: false`), the
   * file-system logger is skipped and a warning is logged. Otherwise the
   * fs-provided logger replaces the default ConsoleLogger via {@link setLogger}.
   *
   * Intended to be called by the bundler/dev generated entry, not by user code.
   *
   * @internal
   */
  public __registerFsLogger(fsLogger: TLogger): void {
    if (!fsLogger) {
      return;
    }

    if (this.#loggerExplicit) {
      this.getLogger().warn(
        `File-system routed logger conflicts with a code-registered logger. Keeping the code-registered logger.`,
      );
      return;
    }

    this.setLogger({ logger: fsLogger });
  }

  /**
   * Registers a file-system routed storage instance (discovered from
   * `storage.ts`) into this Mastra instance.
   *
   * Code-registered storage wins: if the user already passed `storage` to the
   * `new Mastra({storage})` constructor, the file-system storage is skipped
   * and a warning is logged. Otherwise the fs-provided storage replaces the
   * default InMemoryStore via {@link setStorage}.
   *
   * Intended to be called by the bundler/dev generated entry, not by user code.
   *
   * @internal
   */
  public __registerFsStorage(fsStorage: MastraCompositeStore): void {
    if (!fsStorage) {
      return;
    }

    if (this.#storageExplicit) {
      this.getLogger().warn(
        `File-system routed storage conflicts with a code-registered storage. Keeping the code-registered storage.`,
      );
      return;
    }

    this.setStorage(fsStorage);
  }

  /**
   * Registers a file-system routed observability instance (discovered from
   * `observability.ts`) into this Mastra instance.
   *
   * Code-registered observability wins: if the user already passed
   * `observability` to the `new Mastra({observability})` constructor, the
   * file-system instance is skipped with a warning.
   *
   * @internal
   */
  public __registerFsObservability(fsObservability: ObservabilityEntrypoint): void {
    if (!fsObservability) {
      return;
    }

    if (this.#observabilityExplicit) {
      this.getLogger().warn(
        `File-system routed observability conflicts with a code-registered observability. Keeping the code-registered observability.`,
      );
      return;
    }

    if (typeof fsObservability.getDefaultInstance !== 'function') {
      this.getLogger().warn(
        `File-system routed observability.ts did not export a valid ObservabilityEntrypoint. Ignoring.`,
      );
      return;
    }

    this.#observability = fsObservability;
    // Pass an export-suppressed view of the logger to observability so its
    // internal logs never feed back into observability export.
    this.#observability.setLogger({ logger: this.#observabilitySafeLogger() as any });
    this.#observability.setMastraContext({ mastra: this as any });
  }

  /**
   * Registers a file-system routed server config (discovered from
   * `server.ts`) into this Mastra instance.
   *
   * Code-registered server config wins on collision.
   *
   * @internal
   */
  public __registerFsServer(fsServer: ServerConfig): void {
    if (!fsServer) {
      return;
    }

    if (this.#serverExplicit) {
      this.getLogger().warn(
        `File-system routed server config conflicts with a code-registered server config. Keeping the code-registered server config.`,
      );
      return;
    }

    // Preserve apiRoutes accumulated during construction (e.g. channel
    // webhook routes) — they live on #server even when the user never
    // passed a server config explicitly.
    // File-system routes win over signal provider routes on the same method and path.
    const fsRoutes = fsServer.apiRoutes ?? [];
    const existingRoutes = (this.#server?.apiRoutes ?? []).filter(route => {
      const provider = this.#signalProviderRouteOwners.get(route);
      if (!provider) return true;
      const overridden = fsRoutes.some(fsRoute => fsRoute.path === route.path && fsRoute.method === route.method);
      if (overridden) {
        this.getLogger().warn(
          `Signal provider "${provider.id}" route ${route.method} ${route.path} is overridden by a file-system route.`,
        );
      }
      return !overridden;
    });
    const mergedRoutes = [...existingRoutes, ...fsRoutes];
    this.setServer({
      ...fsServer,
      ...(mergedRoutes.length > 0 ? { apiRoutes: mergedRoutes } : {}),
    });
  }

  /**
   * Registers a file-system routed studio config (discovered from
   * `studio.ts`) into this Mastra instance.
   *
   * Code-registered studio config wins on collision.
   *
   * @internal
   */
  public __registerFsStudio(fsStudio: StudioConfig): void {
    if (!fsStudio) {
      return;
    }

    if (this.#studioExplicit) {
      this.getLogger().warn(
        `File-system routed studio config conflicts with a code-registered studio config. Keeping the code-registered studio config.`,
      );
      return;
    }

    this.setStudio(fsStudio);
  }

  /** Drops an agent's processor configurations; registering the agent again re-adds them. */
  #removeProcessorConfigurations(agentId: string): void {
    for (const [processorId, configs] of this.#processorConfigurations) {
      const remaining = configs.filter(c => c.agentId !== agentId);
      if (remaining.length === 0) {
        this.#processorConfigurations.delete(processorId);
      } else if (remaining.length !== configs.length) {
        this.#processorConfigurations.set(processorId, remaining);
      }
    }
  }

  /**
   * Removes an agent from the Mastra instance by its key or ID.
   * Used when stored agents are updated/deleted to allow fresh data to be loaded.
   *
   * @param keyOrId - The agent key or ID to remove
   * @returns true if an agent was removed, false if no agent was found
   *
   * @example
   * ```typescript
   * // Remove by key
   * mastra.removeAgent('myAgent');
   *
   * // Remove by ID
   * mastra.removeAgent('agent-123');
   * ```
   */
  public removeAgent(keyOrId: string): boolean {
    const agents = this.#agents as Record<string, Agent<any>>;

    // Try direct key lookup first
    if (agents[keyOrId]) {
      const removedAgent = agents[keyOrId];
      const agentId = removedAgent?.id;
      delete agents[keyOrId];
      this.#unregisterSignalProviderRoutes(removedAgent);
      this.#stopRemovedAgentChannels(removedAgent);
      // Clear from stored agents cache to prevent stale data
      if (agentId) {
        this.#storedAgentsCache.delete(agentId);
        this.#removeProcessorConfigurations(agentId);
      }
      return true;
    }

    // Try finding by ID
    const key = Object.keys(agents).find(k => agents[k]?.id === keyOrId);
    if (key) {
      const removedAgent = agents[key];
      const agentId = removedAgent?.id;
      delete agents[key];
      this.#unregisterSignalProviderRoutes(removedAgent);
      this.#stopRemovedAgentChannels(removedAgent);
      // Clear from stored agents cache to prevent stale data
      if (agentId) {
        this.#storedAgentsCache.delete(agentId);
        this.#removeProcessorConfigurations(agentId);
      }
      return true;
    }

    // An agent attached to Mastra without being registered (a sub-agent) still registers processor configurations.
    this.#removeProcessorConfigurations(keyOrId);
    return false;
  }

  /**
   * Retrieves a registered vector store by its name.
   *
   * @template TVectorName - The specific vector store name type from the registered vectors
   * @throws {MastraError} When the vector store with the specified name is not found
   *
   * @example Using a vector store for semantic search
   * ```typescript
   * import { PineconeVector } from '@mastra/pinecone';
   * import { OpenAIEmbedder } from '@mastra/embedders';
   *
   * const mastra = new Mastra({
   *   vectors: {
   *     knowledge: new PineconeVector({
   *       apiKey: process.env.PINECONE_API_KEY,
   *       indexName: 'knowledge-base',
   *       embedder: new OpenAIEmbedder({
   *         apiKey: process.env.OPENAI_API_KEY,
   *         model: 'text-embedding-3-small'
   *       })
   *     }),
   *     products: new PineconeVector({
   *       apiKey: process.env.PINECONE_API_KEY,
   *       indexName: 'product-catalog'
   *     })
   *   }
   * });
   *
   * // Get a vector store and perform semantic search
   * const knowledgeBase = mastra.getVector('knowledge');
   * const results = await knowledgeBase.query({
   *   query: 'How to reset password?',
   *   topK: 5
   * });
   *
   * console.log('Relevant documents:', results);
   * ```
   */
  public getVector<TVectorName extends keyof TVectors>(name: TVectorName): TVectors[TVectorName] {
    const vector = this.#vectors?.[name];
    if (!vector) {
      const error = new MastraError({
        id: 'MASTRA_GET_VECTOR_BY_NAME_NOT_FOUND',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: `Vector with name ${String(name)} not found`,
        details: {
          status: 404,
          vectorName: String(name),
          vectors: Object.keys(this.#vectors ?? {}).join(', '),
        },
      });
      this.#logger?.trackException(error);
      throw error;
    }
    return vector;
  }

  /**
   * Retrieves a specific vector store instance by its ID.
   *
   * This method searches for a vector store by its internal ID property.
   * If not found by ID, it falls back to searching by registration key.
   *
   * @throws {MastraError} When the specified vector store is not found
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   vectors: {
   *     embeddings: chromaVector
   *   }
   * });
   *
   * const vectorStore = mastra.getVectorById('chroma-123');
   * ```
   */
  public getVectorById<TVectorName extends keyof TVectors>(id: TVectors[TVectorName]['id']): TVectors[TVectorName] {
    const allVectors = this.#vectors ?? ({} as Record<string, MastraVector>);

    // First try to find by internal ID
    for (const vector of Object.values(allVectors)) {
      if (vector.id === id) {
        return vector as TVectors[TVectorName];
      }
    }

    // Fallback to searching by registration key
    const vectorByKey = allVectors[id];
    if (vectorByKey) {
      return vectorByKey as TVectors[TVectorName];
    }

    const error = new MastraError({
      id: 'MASTRA_GET_VECTOR_BY_ID_NOT_FOUND',
      domain: ErrorDomain.MASTRA,
      category: ErrorCategory.USER,
      text: `Vector store with id ${id} not found`,
      details: {
        status: 404,
        vectorId: String(id),
        vectors: Object.keys(allVectors).join(', '),
      },
    });
    this.#logger?.trackException(error);
    throw error;
  }

  /**
   * Returns all registered vector stores as a record keyed by their names.
   *
   * @example Listing all vector stores
   * ```typescript
   * const mastra = new Mastra({
   *   vectors: {
   *     documents: new PineconeVector({ indexName: 'docs' }),
   *     images: new PineconeVector({ indexName: 'images' }),
   *     products: new ChromaVector({ collectionName: 'products' })
   *   }
   * });
   *
   * const allVectors = mastra.getVectors();
   * console.log(Object.keys(allVectors)); // ['documents', 'images', 'products']
   *
   * // Check vector store types and configurations
   * for (const [name, vectorStore] of Object.entries(allVectors)) {
   *   console.log(`Vector store ${name}:`, vectorStore.constructor.name);
   * }
   * ```
   */
  public listVectors(): TVectors | undefined {
    return this.#vectors;
  }

  /**
   * Adds a new vector store to the Mastra instance.
   *
   * This method allows dynamic registration of vector stores after the Mastra instance
   * has been created. The vector store will be initialized with the current logger.
   *
   * @throws {MastraError} When a vector store with the same key already exists
   *
   * @example
   * ```typescript
   * const mastra = new Mastra();
   * const newVector = new ChromaVector({ id: 'chroma-embeddings' });
   * mastra.addVector(newVector); // Uses vector.id as key
   * // or
   * mastra.addVector(newVector, 'customKey'); // Uses custom key
   * ```
   */
  public addVector<V extends MastraVector>(vector: V, key?: string): void {
    if (!vector) {
      throw createUndefinedPrimitiveError('vector', vector, key);
    }
    const vectorKey = key || vector.id;
    const vectors = this.#vectors as Record<string, MastraVector>;
    if (vectors[vectorKey]) {
      return;
    }

    // Initialize the vector with the logger
    vector.__setLogger(this.#logger || this.getLogger());
    vectors[vectorKey] = vector;
  }

  /**
   * @deprecated Use listVectors() instead
   */
  public getVectors(): TVectors | undefined {
    console.warn('getVectors() is deprecated. Use listVectors() instead.');
    return this.listVectors();
  }

  /**
   * Gets the currently configured deployment provider.
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   deployer: new VercelDeployer({
   *     token: process.env.VERCEL_TOKEN,
   *     projectId: process.env.VERCEL_PROJECT_ID
   *   })
   * });
   *
   * const deployer = mastra.getDeployer();
   * if (deployer) {
   *   await deployer.deploy({
   *     name: 'my-mastra-app',
   *     environment: 'production'
   *   });
   * }
   * ```
   */
  public getDeployer() {
    return this.#deployer;
  }

  /**
   * Gets the global workspace instance.
   * Workspace provides file storage, skills, and code execution capabilities.
   * Agents inherit this workspace unless they have their own configured.
   *
   * @example
   * ```typescript
   * const workspace = mastra.getWorkspace();
   * if (workspace?.skills) {
   *   const skills = await workspace.skills.list();
   * }
   * ```
   */
  public getWorkspace(): Workspace | undefined {
    return this.#workspace;
  }

  /** Gets the configured Vault broker, if any. Grant management belongs here, not in tool code. */
  public getVault(): Vault | undefined {
    return this.#vault;
  }

  /**
   * Retrieves a registered workspace by its ID.
   *
   * Pass `{ optional: true }` to get `undefined` instead of an error when the
   * workspace isn't registered, e.g. when checking before creating it.
   *
   * @throws {MastraError} When the workspace with the specified ID is not found and `optional` is not set
   *
   * @example
   * ```typescript
   * const workspace = mastra.getWorkspaceById('workspace-123');
   * const files = await workspace.filesystem.readdir('/');
   *
   * const existing = mastra.getWorkspaceById('workspace-123', { optional: true });
   * ```
   */
  public getWorkspaceById(id: string, options?: { optional?: false }): Workspace;
  public getWorkspaceById(id: string, options: { optional: true }): Workspace | undefined;
  public getWorkspaceById(id: string, options?: { optional?: boolean }): Workspace | undefined;
  public getWorkspaceById(id: string, options?: { optional?: boolean }): Workspace | undefined {
    const entry = this.#workspaces[id];
    if (!entry) {
      if (options?.optional) return undefined;
      const error = new MastraError({
        id: 'MASTRA_GET_WORKSPACE_BY_ID_NOT_FOUND',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: `Workspace with id ${id} not found`,
        details: {
          status: 404,
          workspaceId: id,
          availableIds: Object.keys(this.#workspaces).join(', '),
        },
      });
      this.#logger?.trackException(error);
      throw error;
    }
    return entry.workspace;
  }

  /**
   * Returns all registered workspaces as a record keyed by their IDs.
   *
   * @example
   * ```typescript
   * const workspaces = mastra.listWorkspaces();
   * for (const [id, entry] of Object.entries(workspaces)) {
   *   console.log(`Workspace ${id}: ${entry.workspace.name} (source: ${entry.source})`);
   * }
   * ```
   */
  public listWorkspaces(): Record<string, RegisteredWorkspace> {
    return { ...this.#workspaces };
  }

  /**
   * Adds a new workspace to the Mastra instance.
   *
   * This method allows dynamic registration of workspaces after the Mastra instance
   * has been created. Workspaces are keyed by their ID.
   *
   * @example
   * ```typescript
   * const workspace = new Workspace({
   *   id: 'project-workspace',
   *   name: 'Project Workspace',
   *   filesystem: new LocalFilesystem({ rootPath: './workspace' })
   * });
   * mastra.addWorkspace(workspace);
   * ```
   */
  public addWorkspace(
    workspace: AnyWorkspace,
    key?: string,
    metadata?: { source?: 'mastra' | 'agent'; agentId?: string; agentName?: string; agentSource?: DefinitionSource },
  ): void {
    if (!workspace) {
      throw createUndefinedPrimitiveError('workspace', workspace, key);
    }
    const source = metadata?.source ?? (metadata?.agentId || metadata?.agentName ? 'agent' : 'mastra');
    if (source === 'agent' && (!metadata?.agentId || !metadata?.agentName)) {
      throw new MastraError({
        id: 'MASTRA_ADD_WORKSPACE_MISSING_AGENT_METADATA',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: 'Agent workspaces must include agentId and agentName.',
        details: { status: 400, workspaceId: key || workspace.id },
      });
    }
    const workspaceKey = key || workspace.id;
    if (this.#workspaces[workspaceKey]) {
      return;
    }

    this.#workspaces[workspaceKey] = {
      workspace,
      source,
      ...(metadata?.agentId ? { agentId: metadata.agentId } : {}),
      ...(metadata?.agentName ? { agentName: metadata.agentName } : {}),
      ...(source === 'agent' && metadata?.agentSource ? { agentSource: metadata.agentSource } : {}),
    };
  }

  /**
   * Removes a registered workspace by its ID.
   *
   * When `destroy` is true, the workspace is destroyed before it is removed from
   * the registry. If destruction fails, the workspace remains registered and the
   * error is rethrown.
   *
   * @example
   * ```typescript
   * await mastra.removeWorkspace('workspace-123', { destroy: true });
   * ```
   */
  public async removeWorkspace(id: string, options?: { destroy?: boolean }): Promise<boolean> {
    const entry = this.#workspaces[id];
    if (!entry) {
      return false;
    }

    if (options?.destroy) {
      await entry.workspace.destroy();
    }

    delete this.#workspaces[id];

    if (this.#workspace === entry.workspace) {
      this.#workspace = undefined;
    }

    return true;
  }

  /**
   * Retrieves a registered workflow by its ID.
   *
   * @template TWorkflowId - The specific workflow ID type from the registered workflows
   * @throws {MastraError} When the workflow with the specified ID is not found
   *
   * @example Getting and executing a workflow
   * ```typescript
   * import { createWorkflow, createStep } from '@mastra/core/workflows';
   * import { z } from 'zod/v4';
   *
   * const processDataWorkflow = createWorkflow({
   *   name: 'process-data',
   *   triggerSchema: z.object({ input: z.string() })
   * })
   *   .then(validateStep)
   *   .then(transformStep)
   *   .then(saveStep)
   *   .commit();
   *
   * const mastra = new Mastra({
   *   workflows: {
   *     dataProcessor: processDataWorkflow
   *   }
   * });
   * ```
   */
  public getWorkflow<TWorkflowId extends keyof TWorkflows>(
    id: TWorkflowId,
    { serialized }: { serialized?: boolean } = {},
  ): TWorkflows[TWorkflowId] {
    const workflow = this.#workflows?.[id];
    if (!workflow) {
      const error = new MastraError({
        id: 'MASTRA_GET_WORKFLOW_BY_ID_NOT_FOUND',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: `Workflow with ID ${String(id)} not found`,
        details: {
          status: 404,
          workflowId: String(id),
          workflows: Object.keys(this.#workflows ?? {}).join(', '),
        },
      });
      this.#logger?.trackException(error);
      throw error;
    }

    if (serialized) {
      return { name: workflow.name } as TWorkflows[TWorkflowId];
    }

    return workflow;
  }

  /**
   * Track an in-flight evented workflow run owned by this instance so
   * {@link shutdown} can let it settle before tearing down pubsub. Returns a
   * release function the caller must invoke once the run has settled.
   *
   * @internal
   */
  __trackEventedRun(execution: Promise<unknown>): () => void {
    // Tracking must never turn a run's rejection into an unhandledRejection;
    // the caller still observes the original promise.
    execution.catch(() => {});
    this.#activeEventedRuns.add(execution);
    return () => {
      this.#activeEventedRuns.delete(execution);
    };
  }

  /**
   * Register a workflow under an internal-only registry.
   *
   * - Without `runId`: stored at the bare `${id}` slot. Used by single-instance
   *   internal workflows (background tasks, score-traces) that are looked up
   *   without a runId.
   * - With `runId`: stored *only* at `${id}:${runId}`. Concurrent or nested
   *   invocations that share a workflow id (e.g. a parent and a sub-agent both
   *   registering their `agentic-loop`) each get their own closure-bound
   *   instance keyed by run, and the bare `${id}` slot is never overwritten by
   *   a run-scoped registration — so a run-scoped lookup can never resolve a
   *   *different* run's instance via an id scan.
   *
   * Pass `{ distributed: true }` (unscoped only) when every process registers
   * the workflow identically, so any process's workers can execute its runs.
   * Its events then travel through the shared pubsub instead of being kept
   * local to the publishing process.
   */
  __registerInternalWorkflow(workflow: AnyWorkflow, runId?: string, options?: { distributed?: boolean }) {
    workflow.__markInternal();
    workflow.__registerMastra(this);
    workflow.__registerPrimitives({
      logger: this.getLogger(),
    });
    if (runId) {
      const key = `${workflow.id}:${runId}`;
      const isNewRegistration = !this.#internalMastraWorkflows[key];
      this.#internalMastraWorkflows[key] = workflow;
      this.#runScopedWorkflowTimestamps.set(key, { lastActivityAt: Date.now(), runId });
      // Pair the registration with a runScope. Multiple workflows can share a
      // runId (parent + nested); we refcount so the scope outlives the first
      // unregister and dies with the last.
      if (isNewRegistration) {
        this.#runScopeRefcounts.set(runId, (this.#runScopeRefcounts.get(runId) ?? 0) + 1);
        if (!this.#runScopes.has(runId)) {
          this.#runScopes.set(runId, createRunScope());
        }
      }
      this.#sweepStaleRunScopedWorkflows();
    } else {
      this.#internalMastraWorkflows[workflow.id] = workflow;
      if (options?.distributed) {
        this.#distributedInternalWorkflowIds.add(workflow.id);
      } else {
        this.#distributedInternalWorkflowIds.delete(workflow.id);
      }
    }
  }

  /**
   * Remove a runId-scoped registration. The unscoped `${id}` entry is left intact
   * so single-instance callers (background tasks, score-traces) continue to resolve.
   *
   * Decrements the refcount for the runScope tied to this runId; when the
   * count hits zero the scope is dropped along with every reference it held.
   */
  __unregisterInternalWorkflow(id: string, runId: string) {
    const key = `${id}:${runId}`;
    const wasRegistered = !!this.#internalMastraWorkflows[key];
    delete this.#internalMastraWorkflows[key];
    this.#runScopedWorkflowTimestamps.delete(key);
    if (wasRegistered) {
      this.#releaseRunScope(runId);
    }
  }

  /**
   * Get the existing runScope for a runId without creating one.
   * Returns undefined when no internal workflow has been registered against
   * the runId — callers should treat this as the run not yet being bootstrapped.
   */
  __getRunScope(runId: string): RunScope | undefined {
    return this.#runScopes.get(runId);
  }

  /**
   * The `storageVersion` of this instance's `durable` defaults. Durable agent wrappers don't take those defaults at
   * registration as native agents do, so they read this one.
   * @internal
   */
  __getDurableStorageVersion(): 1 | 2 | undefined {
    return this.#durable?.storageVersion;
  }

  /**
   * Idempotently allocate a runScope for a runId. Used by call sites (like
   * `loop()`) that need to populate the scope *before* the internal workflow
   * registration lands. The scope is held until the matching internal-workflow
   * registration is released or the TTL sweep evicts it.
   *
   * Bumps the refcount so the scope cannot be freed before the caller is done
   * with it; callers MUST pair this with `__releaseRunScope(runId)`.
   */
  __createRunScope(runId: string): RunScope {
    let scope = this.#runScopes.get(runId);
    if (!scope) {
      scope = createRunScope();
      this.#runScopes.set(runId, scope);
    }
    this.#runScopeRefcounts.set(runId, (this.#runScopeRefcounts.get(runId) ?? 0) + 1);
    return scope;
  }

  /**
   * Decrement the runScope refcount; drops the scope when the count reaches
   * zero. Public so callers that called `__createRunScope` directly (e.g.,
   * `loop()` hydration) can release their hold without unregistering a
   * workflow.
   */
  __releaseRunScope(runId: string): void {
    this.#releaseRunScope(runId);
  }

  #releaseRunScope(runId: string): void {
    const next = (this.#runScopeRefcounts.get(runId) ?? 0) - 1;
    if (next <= 0) {
      this.#runScopeRefcounts.delete(runId);
      this.#runScopes.delete(runId);
    } else {
      this.#runScopeRefcounts.set(runId, next);
    }
  }

  /**
   * Whether this process consumes workflow-execution events itself, i.e.
   * whether a `workflow.start` published here would be handled here.
   *
   * True when a local OrchestrationWorker is pulling the `workflows` topic,
   * or when a push-only pubsub has `handleWorkflowEvent` wired directly
   * (`#wirePushWorkflowSubscription`).
   *
   * The scheduler uses this to keep a scheduled fire on the instance that
   * claimed it (#19169). Scheduler and execution workers start through
   * separate paths (`#startSchedulingWorkers` / `#startExecutionWorkers`),
   * so a scheduler-only process is a supported topology and must keep
   * publishing to the shared topic instead of stranding the fire locally.
   *
   * @internal
   */
  __hasLocalWorkflowExecution(): boolean {
    if (this.#pushSubscription) return true;
    // A worker stopped at the start of shutdown() still reports running while its deliveries drain, but it has
    // already unsubscribed: an event kept local now would reach nobody.
    if (this.#workflowIntakeStopped) return false;
    // A worker still starting has not subscribed yet: a local-only event would reach nobody.
    const orchestration = this.#workers.find(w => w.name === 'orchestration');
    return !!orchestration?.isStarted;
  }

  /**
   * Register the durable experiment workflow (`__mastra-experiment`) once.
   * Registered `distributed` because every process registers it identically,
   * so whichever process receives a run's events can execute them.
   *
   * @internal
   */
  async __ensureExperimentWorkflow(): Promise<void> {
    if (this.__hasInternalWorkflow(EXPERIMENT_WORKFLOW_ID)) return;
    // Dynamic import: the workflow module pulls in the evented engine, which
    // would create a static import cycle through `mastra`.
    const { buildExperimentWorkflow } = await import('../datasets/experiment/workflow.js');
    if (this.__hasInternalWorkflow(EXPERIMENT_WORKFLOW_ID)) return;
    this.__registerInternalWorkflow(buildExperimentWorkflow() as unknown as AnyWorkflow, undefined, {
      distributed: true,
    });
  }

  __hasInternalWorkflow(id: string, runId?: string): boolean {
    if (runId) {
      // Only the exact run-scoped entry or the genuinely-unscoped slot — never
      // another run's `${id}:${otherRunId}` registration.
      if (this.#internalMastraWorkflows[`${id}:${runId}`]) {
        this.#touchRunScopedWorkflow(id, runId);
        return true;
      }
      return !!this.#internalMastraWorkflows[id];
    }
    return !!this.#internalMastraWorkflows[id];
  }

  /**
   * Whether this internal workflow event must stay in this process. A
   * run-scoped registration always qualifies; an unscoped one does unless it
   * was registered `distributed`. A distributed workflow's `workflows` events
   * stay local on stores without atomic occurrence guards. Guarded stores
   * allow workers to publish reclaimable continuations through the broker.
   * Its `workflows-finish` events always cross, since
   * the process waiting for the result may not be the one that ran it.
   */
  #isProcessLocalInternalWorkflow(id: string, runId: string, topic: string, guarded: boolean): boolean {
    if (!this.__hasInternalWorkflow(id, runId)) return false;
    if (this.#internalMastraWorkflows[`${id}:${runId}`]) return true;
    if (!this.#distributedInternalWorkflowIds.has(id)) return true;
    return topic === 'workflows' && !guarded && this.__hasLocalWorkflowExecution();
  }

  /**
   * Mark a run-scoped registration as active so the lazy TTL sweep measures
   * idle time rather than total run duration. Only refreshes an entry that
   * already exists at the exact `${id}:${runId}` key — resolving the bare
   * unscoped `${id}` slot says nothing about a run's liveness, and this must
   * never create an entry.
   */
  #touchRunScopedWorkflow(id: string, runId: string) {
    const entry = this.#runScopedWorkflowTimestamps.get(`${id}:${runId}`);
    if (entry) {
      entry.lastActivityAt = Date.now();
    }
  }

  /**
   * Returns `true` when this Mastra instance can resolve the workflow
   * identified by `workflowId` + `runId`.  Mirrors the resolution order in
   * the WEP's `#dispatch` — internal registry → nested (parentWorkflow
   * present) → public registry — without side-effects.
   *
   * Used by the push-subscription guard in {@link startWorkers} to drop
   * cross-process events for internal workflows that belong to another
   * process.
   */
  #ownsWorkflow(workflowId: string, runId: string, parentWorkflow: unknown): boolean {
    // 1. Internal registry (run-scoped execution-workflow, agentic-loop, etc.)
    if (this.__hasInternalWorkflow(workflowId, runId)) return true;
    // 2. Nested workflow — walk up the parentWorkflow chain to the root and
    //    verify that the root workflow is owned by this instance. Without this
    //    check, cross-process subscribers would process foreign nested events
    //    (the parentWorkflow field is truthy on both processes) and publish
    //    spurious workflow.fail events that kill the correct owner's run.
    if (parentWorkflow) {
      let root = parentWorkflow as { workflowId?: string; runId?: string; parentWorkflow?: unknown };
      while (root.parentWorkflow) {
        root = root.parentWorkflow as typeof root;
      }
      const rootId = root.workflowId as string | undefined;
      const rootRunId = root.runId as string | undefined;
      if (rootId && rootRunId) {
        return this.#ownsWorkflow(rootId, rootRunId, undefined);
      }
      // Malformed chain — fall through to public registry check below.
    }
    // 3. Public workflow registry — direct lookup to avoid telemetry noise
    //    from getWorkflowById() on the expected "foreign workflow" path.
    const workflows = this.#workflows as Record<string, AnyWorkflow> | undefined;
    if (workflows?.[workflowId]) return true;
    return Object.values(workflows ?? {}).some(w => w.id === workflowId);
  }

  __getInternalWorkflow(id: string, runId?: string): AnyWorkflow {
    let workflow: AnyWorkflow | undefined;
    if (runId) {
      workflow = this.#internalMastraWorkflows[`${id}:${runId}`];
      if (workflow) {
        this.#touchRunScopedWorkflow(id, runId);
      } else {
        workflow = this.#internalMastraWorkflows[id];
      }
    } else {
      workflow = this.#internalMastraWorkflows[id];
    }
    if (!workflow) {
      throw new MastraError({
        id: 'MASTRA_GET_INTERNAL_WORKFLOW_BY_ID_NOT_FOUND',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.SYSTEM,
        text: `Workflow with id ${String(id)} not found`,
        details: {
          status: 404,
          workflowId: String(id),
        },
      });
    }

    return workflow;
  }

  /**
   * @internal Records the tracing context for an evented workflow run so the
   * event processor can nest step spans under the run's parent span. The
   * `currentSpan` is non-serializable, so it is held here rather than passed
   * through the engine's pubsub events.
   */
  __registerRunTracingContext(runId: string, tracingContext: TracingContext) {
    this.#runTracingContexts.set(runId, tracingContext);
  }

  /** @internal Returns the tracing context recorded for an evented workflow run. */
  __getRunTracingContext(runId: string): TracingContext | undefined {
    return this.#runTracingContexts.get(runId);
  }

  /** @internal Clears the tracing context once an evented workflow run finishes. */
  __unregisterRunTracingContext(runId: string) {
    this.#runTracingContexts.delete(runId);
  }

  /**
   * Lazily evict run-scoped internal workflow entries that have been *idle*
   * longer than {@link Mastra.INTERNAL_WORKFLOW_TTL_MS}. Called on every new
   * run-scoped registration so cleanup is proportional to activity — zero
   * overhead when the system is idle.
   *
   * Idleness, not age: every lookup a run makes against its own registration
   * refreshes `lastActivityAt` (see `#touchRunScopedWorkflow`), so a run that
   * executes for longer than the TTL is never evicted mid-flight. Only a run
   * that has stopped touching its registration — suspended and never resumed,
   * or abandoned — ages out. This matches how the agent thread-stream runtime
   * treats the shared `MASTRA_SUSPENDED_RUN_TTL_MS` bound, which only expires
   * records that are actually parked.
   */
  #sweepStaleRunScopedWorkflows() {
    const now = Date.now();
    for (const [key, entry] of this.#runScopedWorkflowTimestamps) {
      if (now - entry.lastActivityAt > Mastra.INTERNAL_WORKFLOW_TTL_MS) {
        delete this.#internalMastraWorkflows[key];
        this.#runScopedWorkflowTimestamps.delete(key);
        // Release the matching scope using the runId we stored at registration
        // time — never parse it back out of the composite key, since callers
        // can pass runIds that contain ':'.
        this.#releaseRunScope(entry.runId);
        // Surface the eviction so operators can investigate long-suspended
        // runs that never resumed. The refcounted lifecycle in
        // `__createRunScope`/`__releaseRunScope` covers the happy path; this
        // branch only fires when a registration went idle past the TTL.
        this.#logger.warn('Evicted stale run-scoped workflow after TTL expired', {
          runId: entry.runId,
          idleMs: now - entry.lastActivityAt,
          ttlMs: Mastra.INTERNAL_WORKFLOW_TTL_MS,
        });
      }
    }
  }

  /**
   * Retrieves a registered workflow by its unique ID.
   *
   * This method searches for a workflow using its internal ID property. If no workflow
   * is found with the given ID, it also attempts to find a workflow using the ID as
   * a name.
   *
   * @throws {MastraError} When no workflow is found with the specified ID
   *
   * @example Finding a workflow by ID
   * ```typescript
   * const mastra = new Mastra({
   *   workflows: {
   *     dataProcessor: createWorkflow({
   *       name: 'process-data',
   *       triggerSchema: z.object({ input: z.string() })
   *     }).commit()
   *   }
   * });
   *
   * // Get the workflow's ID
   * const workflow = mastra.getWorkflow('dataProcessor');
   * const workflowId = workflow.id;
   *
   * // Later, retrieve the workflow by ID
   * const sameWorkflow = mastra.getWorkflowById(workflowId);
   * console.log(sameWorkflow.name); // "process-data"
   * ```
   */
  public getWorkflowById<TWorkflowName extends keyof TWorkflows>(
    id: TWorkflows[TWorkflowName]['id'],
  ): TWorkflows[TWorkflowName] {
    let workflow = Object.values(this.#workflows).find(a => a.id === id);

    if (!workflow) {
      try {
        workflow = this.getWorkflow(id);
      } catch {
        // do nothing
      }
    }

    if (!workflow) {
      const error = new MastraError({
        id: 'MASTRA_GET_WORKFLOW_BY_ID_NOT_FOUND',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: `Workflow with id ${String(id)} not found`,
        details: {
          status: 404,
          workflowId: String(id),
          workflows: Object.keys(this.#workflows ?? {}).join(', '),
        },
      });
      this.#logger?.trackException(error);
      throw error;
    }

    return workflow as TWorkflows[TWorkflowName];
  }

  /**
   * Every RUNNING/WAITING run of the workflows recovery restarts, with full snapshots, read in one
   * call per workflow and status. `restartAllActiveWorkflowRuns()` lists summaries instead.
   */
  public async listActiveWorkflowRuns(): Promise<WorkflowRuns> {
    const storage = this.#storage;
    if (!storage) {
      this.#logger.debug('Cannot get active workflow runs. Mastra storage is not initialized');
      return { runs: [], total: 0 };
    }

    const activeRunsByWorkflow = await Promise.all(
      this.#restartableWorkflows().map(workflow => workflow.listActiveWorkflowRuns()),
    );

    const allRuns = activeRunsByWorkflow.flatMap(activeRuns => activeRuns.runs);
    const allTotal = activeRunsByWorkflow.reduce((total, activeRuns) => total + activeRuns.total, 0);

    return {
      runs: allRuns,
      total: allTotal,
    };
  }

  /**
   * The workflows whose active runs the recovery sweep restarts (see {@link isRecoveryRestartable}).
   * Filtered before listing, so opted-out workflows cost no storage queries.
   */
  #restartableWorkflows(): AnyWorkflow[] {
    return Object.values(this.#workflows).filter(workflow => isRecoveryRestartable(workflow));
  }

  /**
   * Whether the pubsub's broker recovers run `runId` of `workflow`, so recovery never lists, reads
   * or restarts it: an evented run whose events reach a broker that redelivers a dead worker's
   * unacked message to another worker. A scheduled run whose events stay in the publishing process
   * (see {@link isProcessLocalScheduledRunId}) has no message at the broker, so it is not one.
   */
  #brokerOwnsRun(workflow: AnyWorkflow, runId: string): boolean {
    return (
      workflow.engineType === 'evented' &&
      this.#pubsub.__rawBus().redeliversUnacked &&
      !isProcessLocalScheduledRunId(runId)
    );
  }

  /**
   * Restarts the RUNNING/WAITING runs of the registered workflows that no process runs any more,
   * `recovery.workflowConcurrency` at a time (default 5).
   *
   * A default-engine run counts as stopped once no instance holds its run lease and
   * `recovery.workflowGraceMs` passed since it or its lease last changed. A run still live or in
   * its grace period is left to the recovery loop (see {@link Mastra.startWorkers}); this call
   * doesn't look at it again. Without run fencing in the store, every active default-engine run is
   * restarted.
   *
   * An evented run on a pubsub whose broker redelivers unacked messages
   * (`PubSub.redeliversUnacked`) is left to the broker and never read, except a scheduled run
   * whose events stay in the process. Every other evented run is restarted at once, by this call
   * only: the recovery loop never restarts evented runs.
   *
   * Resolves once every restart its pass queued finished. Runs an earlier pass already queued are
   * skipped and not awaited. A call made while a default-engine pass is still handing out restarts
   * joins it. Failures are logged per run and never reject. Once `shutdown()` starts, no further
   * runs are restarted.
   */
  public async restartAllActiveWorkflowRuns(): Promise<void> {
    let workflowsStore: WorkflowsStorage | undefined;
    try {
      workflowsStore = await this.#storage?.getStore('workflows');
    } catch (error) {
      this.#logger.error('Failed to recover stopped workflow runs', { error });
      return;
    }

    if (!workflowsStore) {
      this.#logger.debug('Cannot restart active workflow runs. Mastra storage is not initialized');
      return;
    }

    const runFencing = await this.#supportsRunFencing(workflowsStore);
    const passes = await Promise.all([
      // Tracked, as the shared default-engine pass is, so shutdown() waits while it reads the store.
      this.#trackDurableRecovery(this.#runRecoveryPass({ workflowsStore, runFencing, engine: 'evented' })),
      // Never gated on the recovery leader: the leader lists only the workflows it registers, and a
      // restarted run executes where it is restarted, so each booting instance restarts its own.
      this.#recoverStoppedRuns(workflowsStore, runFencing),
    ]);
    await Promise.all(passes.map(pass => pass.settled));
  }

  /** The default-engine recovery pass still handing out restarts, which overlapping callers share, or a new one. */
  #recoverStoppedRuns(workflowsStore: WorkflowsStorage, runFencing: boolean): Promise<RecoveryPass> {
    if (!this.#recoveryPass) {
      const pass = this.#runRecoveryPass({ workflowsStore, runFencing, engine: 'default' });
      this.#recoveryPass = pass;
      // `#runRecoveryPass` never rejects. A pass that already ended must not clear a newer one.
      void pass.finally(() => {
        if (this.#recoveryPass === pass) {
          this.#recoveryPass = undefined;
        }
      });
    }

    return this.#recoveryPass;
  }

  /**
   * One recovery pass over the run summaries of `engine`'s workflows and their run leases (see
   * {@link recoveryVerdict}); never rejects.
   */
  async #runRecoveryPass({
    workflowsStore,
    runFencing,
    engine,
  }: {
    workflowsStore: WorkflowsStorage;
    runFencing: boolean;
    engine: RecoveryEngine;
  }): Promise<RecoveryPass> {
    const restarts: Promise<void>[] = [];
    const failedRestarts = this.#failedRecoveryRestarts[engine];
    let earliestDueAt: number | undefined;
    try {
      const listed = await this.#listActiveRunSummaries(workflowsStore, engine);
      // A failed run that is no longer active cannot fail again, so it is forgotten.
      const listedKeys = new Set(listed.map(({ run }) => recoveryRunKey(run.workflowName, run.runId)));
      for (const key of failedRestarts) {
        if (!listedKeys.has(key)) {
          failedRestarts.delete(key);
        }
      }

      const candidates = await this.#recoveryCandidates(workflowsStore, listed);
      const graceMs = this.#workflowGraceMs();

      for (let start = 0; start < candidates.length; start += RECOVERY_OWNERSHIP_BATCH_SIZE) {
        if (this.#shuttingDown) {
          break;
        }

        // A run an earlier pass handed out and that is still queued or running here is that pass's to restart.
        const batch = candidates
          .slice(start, start + RECOVERY_OWNERSHIP_BATCH_SIZE)
          .filter(({ run }) => !this.#queuedRecoveryRestarts.has(recoveryRunKey(run.workflowName, run.runId)));
        const leased = runFencing ? batch.filter(({ workflow }) => usesRunLease(workflow)) : [];
        const owners = leased.length > 0 ? await this.#readRunOwners(workflowsStore, leased) : undefined;
        const now = Date.now();

        for (const candidate of batch) {
          if (this.#shuttingDown) {
            break;
          }

          const { workflow, run } = candidate;
          let verdict: RecoveryVerdict;
          if (!runFencing || !usesRunLease(workflow)) {
            // Nothing tells a live run from a stopped one: without run fencing, and for an evented run, which
            // holds no run lease. Such a run is restarted at once, as before the recovery rule existed.
            verdict = { restart: true };
          } else if (!owners) {
            // The leases could not be read: the next pass looks again. Counted as live, so a broken read does
            // not bring that pass forward.
            verdict = { restart: false, live: true, dueAt: now + graceMs };
          } else {
            verdict = recoveryVerdict({ owner: owners.get(run.runId), updatedAt: run.updatedAt, graceMs, now });
          }

          if (verdict.restart) {
            // Queued without waiting for a slot, so long restarts never hold up the pass.
            const key = recoveryRunKey(run.workflowName, run.runId);
            const restart = this.#queueRecoveryRestart({ workflow, run, workflowsStore, runFencing }).then(
              () => void failedRestarts.delete(key),
              error => {
                // Every pass retries a run whose restart throws, so only its first failure is an error.
                const context = { workflow: workflow.id, runId: run.runId, error };
                if (failedRestarts.has(key)) {
                  this.#logger.debug('Failed to restart workflow run again', context);
                } else {
                  failedRestarts.add(key);
                  this.#logger.error('Failed to restart workflow run', context);
                }
              },
            );
            restarts.push(restart);
            continue;
          }

          // A run left in its grace period moves the recovery loop's next pass up. A live run doesn't: its
          // lease is renewed while it runs, so its due time keeps moving, and the loop's interval bounds how
          // long a run whose process dies waits past it.
          if (!verdict.live) {
            earliestDueAt = Math.min(earliestDueAt ?? Infinity, verdict.dueAt);
          }
        }
      }
    } catch (error) {
      this.#logger.error('Failed to recover stopped workflow runs', { error });
    }

    // Each restart logs its own failure and never rejects.
    return { earliestDueAt, settled: Promise.all(restarts).then(() => {}) };
  }

  /**
   * Restarts a run the recovery pass picked once `#recoveryRestarts` has a free slot, and rejects when
   * the restart fails. The run counts as queued meanwhile, so recovery leaves it to this restart, and a
   * run that is already queued resolves at once without a second restart.
   *
   * A default-engine run's verdict is from a lease read before the run was queued. While it waited for a
   * slot, another instance can have restarted the run and stopped again; `restart()` alone would not see
   * that, as it ignores the grace period. So the lease is read once more first.
   */
  #queueRecoveryRestart({
    workflow,
    run,
    workflowsStore,
    runFencing,
  }: {
    workflow: AnyWorkflow;
    run: WorkflowRun;
    workflowsStore: WorkflowsStorage;
    runFencing: boolean;
  }): Promise<void> {
    const restartIfStopped = async () => {
      if (this.#shuttingDown) {
        return;
      }

      if (runFencing && usesRunLease(workflow)) {
        let owners: Map<string, RunOwnershipRecord>;
        try {
          owners = await workflowsStore.getRunOwnerships({ runIds: [run.runId] });
        } catch (error) {
          // As for a failed batch read: the next pass looks again.
          this.#logger.warn('Failed to read workflow run lease before restarting', {
            workflow: workflow.id,
            runId: run.runId,
            error,
          });
          return;
        }

        const verdict = recoveryVerdict({
          owner: owners.get(run.runId),
          updatedAt: run.updatedAt,
          graceMs: this.#workflowGraceMs(),
          now: Date.now(),
        });
        if (!verdict.restart) {
          return;
        }
      }

      await this.#restartWorkflowRun(workflow, run.runId);
    };

    // Checked here, right before the add: a pass checks before its lease read, and another pass can queue
    // the run during that read.
    const key = recoveryRunKey(run.workflowName, run.runId);
    if (this.#queuedRecoveryRestarts.has(key)) {
      return Promise.resolve();
    }

    this.#queuedRecoveryRestarts.add(key);
    return this.#recoveryRestarts
      .run(() => this.#trackDurableRecovery(restartIfStopped()))
      .finally(() => this.#queuedRecoveryRestarts.delete(key));
  }

  /** The grace period of the recovery rule (`recovery.workflowGraceMs`). */
  #workflowGraceMs(): number {
    return this.#recoveryConfig.workflowGraceMs ?? DEFAULT_WORKFLOW_GRACE_MS;
  }

  /**
   * Whether the pass can read run leases. A failed probe counts as no, which restarts every active
   * run as a store without leases does: `restart()` probes again and refuses a run another process
   * still holds.
   */
  async #supportsRunFencing(workflowsStore: WorkflowsStorage): Promise<boolean> {
    try {
      return await workflowsStore.supportsRunFencing();
    } catch (error) {
      this.#logger.warn('Failed to check run fencing support before restarting workflow runs', { error });
      return false;
    }
  }

  /**
   * Every RUNNING/WAITING run of the restartable workflows on `engine` that recovery may restart, as
   * summaries without step results. Runs the broker recovers (see `#brokerOwnsRun`) are left out.
   */
  async #listActiveRunSummaries(
    workflowsStore: WorkflowsStorage,
    engine: RecoveryEngine,
  ): Promise<RecoveryCandidate[]> {
    const redelivers = this.#pubsub.__rawBus().redeliversUnacked;
    const workflows = this.#restartableWorkflows().filter(workflow => workflow.engineType === engine);
    const listed = await Promise.all(
      workflows.map(async workflow => {
        // On a redelivering broker the only evented runs recovery restarts are scheduled ones, and only a
        // workflow with declarative schedules has those. The other evented workflows cost no listing.
        if (workflow.engineType === 'evented' && redelivers && collectWorkflowScheduleConfigs(workflow).length === 0) {
          return [];
        }

        try {
          // A run that moved from one status to the other between the two reads is listed under both.
          const runs = new Map<string, WorkflowRun>();
          for (const status of ACTIVE_RUN_STATUSES) {
            const { runs: listedRuns } = await this.#recoveryListings.run(() =>
              workflowsStore.listWorkflowRuns({ workflowName: workflow.id, status, perPage: false, summary: true }),
            );
            for (const run of listedRuns) {
              if (!runs.has(run.runId) && !this.#brokerOwnsRun(workflow, run.runId)) {
                runs.set(run.runId, run);
              }
            }
          }
          // An evented start is stored `pending` with its input until a worker takes it. Here no broker redelivers
          // it, so a start whose process stopped before a worker took it is restarted like a run that stopped while
          // running. Read in full: a summary has no input to tell it from a run that was only created.
          if (workflow.engineType === 'evented' && !redelivers) {
            const { runs: pendingRuns } = await this.#recoveryListings.run(() =>
              workflowsStore.listWorkflowRuns({ workflowName: workflow.id, status: 'pending', perPage: false }),
            );
            for (const run of pendingRuns) {
              if (!runs.has(run.runId) && isStartedTopLevelRun(run.snapshot)) runs.set(run.runId, run);
            }
          }

          return [...runs.values()].map(run => ({ workflow, run }));
        } catch (error) {
          // A store error while listing one workflow's runs must not leave the other workflows unrecovered.
          this.#logger.error('Failed to list active workflow runs for recovery', { workflow: workflow.id, error });
          return [];
        }
      }),
    );

    return listed.flat();
  }

  /** The listed runs the recovery rule applies to, after nested runs are left to or canceled by their parents. */
  async #recoveryCandidates(
    workflowsStore: WorkflowsStorage,
    listed: RecoveryCandidate[],
  ): Promise<RecoveryCandidate[]> {
    const activeRuns = new Set(listed.map(({ run }) => recoveryRunKey(run.workflowName, run.runId)));
    // One lookup per parent per pass: a crashed foreach leaves one nested run per item, all under the same parent.
    const parentStatusOf = createNestedRunParentStatusLookup({ store: workflowsStore });
    const candidates: RecoveryCandidate[] = [];

    for (const candidate of listed) {
      const { run } = candidate;
      const parent = nestedRunParentOf(run.snapshot);
      if (!parent) {
        candidates.push(candidate);
        continue;
      }

      // The active parent's recovery re-drives it; restarting it as well would run it twice. This needs every
      // workflow listed first, since the parent can belong to a workflow listed after it.
      if (activeRuns.has(recoveryRunKey(parent.workflowName, parent.runId))) {
        continue;
      }

      // A nested run is collected by its parent's step, so the parent's stored status decides what
      // restarting it standalone would do: run it twice while the parent drives it, or re-run the
      // item after the parent already finished it. A pass lists one engine's runs, so a registered
      // default-engine workflow nested in an evented parent costs this lookup, once per parent per
      // pass, and is skipped while that parent runs.
      try {
        const parentStatus = await parentStatusOf(parent);
        const recovery = nestedRunRecoveryAction(parentStatus);
        if (recovery === 'restart') {
          candidates.push(candidate);
        } else if (recovery === 'cancel') {
          await cancelNestedRun({
            store: workflowsStore,
            workflowName: run.workflowName,
            runId: run.runId,
            expectedStatus: nestedRunStatusOf(run.snapshot),
            logger: this.#logger,
          });
        } else {
          // Nothing is wrong here: the parent can still drive this run. Logged because a nested
          // run left waiting on a parent that never restarts is otherwise only visible in the
          // nested workflow's own active runs.
          this.#logger.debug('Left a nested workflow run for its parent to drive', {
            workflow: run.workflowName,
            runId: run.runId,
            parentWorkflow: parent.workflowName,
            parentRunId: parent.runId,
            parentStatus,
          });
        }
      } catch (error) {
        // One nested run's lookup must not stop the pass, or unrelated runs go unrecovered.
        this.#logger.error('Failed to recover nested workflow run', {
          workflow: run.workflowName,
          runId: run.runId,
          error,
        });
      }
    }

    return candidates;
  }

  /** The run leases of one batch of default-engine runs, read in one call; `undefined` when the read fails. */
  async #readRunOwners(
    workflowsStore: WorkflowsStorage,
    batch: RecoveryCandidate[],
  ): Promise<Map<string, RunOwnershipRecord> | undefined> {
    try {
      return await workflowsStore.getRunOwnerships({ runIds: batch.map(({ run }) => run.runId) });
    } catch (error) {
      this.#logger.warn('Failed to read workflow run leases before restarting', { runs: batch.length, error });
      return undefined;
    }
  }

  /**
   * Restarts one run the recovery pass picked. When another process won a default-engine run in
   * the meantime, `restart()` refuses with `WORKFLOW_RESTART_RUN_OWNED` and the run is left to the
   * recovery loop's next pass. Other failures reject, for the caller to log or retry. The restart
   * holds its slot until the run ends.
   */
  async #restartWorkflowRun(workflow: AnyWorkflow, runId: string): Promise<void> {
    // The reads before it can outlast the start of shutdown.
    if (this.#shuttingDown) {
      return;
    }

    const run = await workflow.createRun({ runId });
    try {
      await run.restart();
    } catch (error) {
      // Another process took the run over while this restart drove it; that process finishes it.
      if (runFenceConflictOf(error)?.runId === runId) {
        this.#logger.debug('Stopped restarting workflow run another process took over', {
          workflow: workflow.id,
          runId,
        });
        return;
      }
      if (!(error instanceof MastraError && error.id === 'WORKFLOW_RESTART_RUN_OWNED')) {
        throw error;
      }

      this.#logger.debug('Skipped restarting workflow run owned by a live process', { workflow: workflow.id, runId });
      return;
    }

    this.#logger.debug('Restarted workflow run', { workflow: workflow.id, runId });
  }

  /**
   * Whether this instance is the recovery leader: it holds the `::recovery-leader` run-owners row,
   * or takes it now when no other instance holds it live. A taken row is renewed until
   * `#releaseRecoveryLeader()`, so the leader keeps it across passes; when this instance dies the
   * row lapses after the lease TTL and the next instance to try takes it. Only the loop's ticks call
   * this, one at a time. Rejects when the store fails the claim.
   */
  #leadWorkflowRecovery(workflowsStore: WorkflowsStorage): Promise<boolean> {
    if (this.#recoveryLeader) {
      return Promise.resolve(true);
    }

    this.#recoveryLeaderClaim = this.#claimRecoveryLeader(workflowsStore).finally(() => {
      this.#recoveryLeaderClaim = undefined;
    });
    return this.#recoveryLeaderClaim;
  }

  /** One non-forced claim of the recovery leader row; see `#leadWorkflowRecovery`. */
  async #claimRecoveryLeader(workflowsStore: WorkflowsStorage): Promise<boolean> {
    const claim = await workflowsStore.claimRunOwnership({
      runId: RECOVERY_LEADER_KEY,
      ownerId: crypto.randomUUID(),
      leaseMs: WORKFLOW_RUN_LEASE_TTL_MS,
      force: false,
    });
    if (!claim.acquired) {
      return false;
    }

    const fence: RunFence = {
      runId: RECOVERY_LEADER_KEY,
      generation: claim.record.generation,
      ownerId: claim.record.ownerId,
    };
    const leader = { store: workflowsStore, fence, stopRenewing: () => {} };
    // The renewals outlive the call that claimed, which may run inside a durable run; they must not carry its fence.
    leader.stopRenewing = runOutsideRunFenceScope(() =>
      renewWorkflowLease({
        store: workflowsStore,
        fence,
        onLost: owner => {
          if (this.#recoveryLeader === leader) {
            this.#recoveryLeader = undefined;
          }

          this.#logger.warn('Lost the workflow recovery leader lease; another instance may lead recovery now', {
            owner: owner?.ownerId,
          });
        },
        onError: error => this.#logger.warn('Failed to renew the workflow recovery leader lease', { error }),
      }),
    );
    this.#recoveryLeader = leader;
    return true;
  }

  /** Hands the recovery leader row back, if this instance holds it, so another instance can take it at once. */
  async #releaseRecoveryLeader(): Promise<void> {
    // A claim in flight could otherwise take the row after this release and keep renewing it.
    await this.#recoveryLeaderClaim?.catch(() => {});
    const leader = this.#recoveryLeader;
    if (!leader) {
      return;
    }

    this.#recoveryLeader = undefined;
    leader.stopRenewing();
    try {
      await leader.store.releaseRunOwnership(leader.fence);
    } catch (error) {
      this.#logger.warn('Failed to release the workflow recovery leader lease', { error });
    }
  }

  /**
   * Starts the recovery loop unless it runs, recovery is off, or this instance has no storage or
   * workers; the caller checks that this instance handles workflow events.
   *
   * Each tick tries to lead (see `#leadWorkflowRecovery`); only the leader runs a pass, over
   * default-engine runs only. The first tick runs now; a `restartAllActiveWorkflowRuns()` call made
   * while this instance's pass runs, such as the server's at boot, joins it. Each later tick runs a scan
   * interval after the previous one handed out its restarts, or sooner when a run that pass found
   * in its grace period comes due first (see {@link nextWorkflowScanDelay}). The loop stops for
   * good on a store without run fencing, where nothing tells a live run from a stopped one.
   */
  #startWorkflowRecoveryLoop(): void {
    if (
      this.#stopWorkflowRecoveryLoop ||
      this.#recoveryConfig.workflows === 'off' ||
      !this.#storage ||
      this.#workersDisabled
    ) {
      return;
    }

    let stopChain: (() => void) | undefined;
    const stop = () => {
      stopChain?.();
      if (this.#stopWorkflowRecoveryLoop === stop) {
        this.#stopWorkflowRecoveryLoop = undefined;
      }
    };
    this.#stopWorkflowRecoveryLoop = stop;

    let dueAt: number | undefined;
    // Never rejects, as `repeatAfterSettled` requires.
    const tick = async () => {
      dueAt = undefined;
      // With no default-engine workflow to recover there is nothing to lead: no claim, and no lease renewals.
      // Checked per tick, as workflows can be added after startWorkers().
      if (!this.#restartableWorkflows().some(usesRunLease)) {
        return;
      }

      try {
        const workflowsStore = await this.#storage?.getStore('workflows');
        if (!workflowsStore) {
          return;
        }

        // A failed probe throws and skips the tick: some stores (MongoDB) fail it until one succeeds.
        if (!(await workflowsStore.supportsRunFencing())) {
          stop();
          return;
        }

        // A stopWorkers() during the awaits above already released the row: a claim now would hold it for good.
        if (this.#stopWorkflowRecoveryLoop !== stop) {
          return;
        }

        if (!(await this.#leadWorkflowRecovery(workflowsStore))) {
          return;
        }

        // Stopped during the claim, which the release waited for: the row is handed back, so no pass either.
        if (this.#stopWorkflowRecoveryLoop !== stop) {
          return;
        }

        // shutdown() waits for this pass and for each restart it hands out; the tick waits only for the handing
        // out, so a long restart never holds up the next pass.
        const pass = await this.#recoverStoppedRuns(workflowsStore, true);
        dueAt = pass.earliestDueAt;
      } catch (error) {
        this.#logger.warn('Workflow recovery loop skipped a pass', { error });
      }
    };

    // Started from startWorkers(), which may run inside a durable run; the passes must not carry its write fence.
    stopChain = runOutsideRunFenceScope(() =>
      repeatAfterSettled(tick, () => nextWorkflowScanDelay(this.#recoveryConfig.workflowScanIntervalMs!, dueAt), {
        immediately: true,
      }),
    );
  }

  /**
   * The resolved boot-time recovery configuration for this Mastra instance.
   * See {@link Config.recovery}.
   */
  get recoveryConfig(): MastraRecoveryConfig {
    return this.#recoveryConfig;
  }

  /**
   * True once `shutdown()` has started. Durable agents use it to checkpoint
   * in-flight runs so they can be recovered after the process exits.
   * @internal
   */
  get __shuttingDown(): boolean {
    return this.#shuttingDown;
  }

  /**
   * Re-drive every orphaned RUNNING durable-agent run across every registered
   * `DurableAgent`. Delegates to `DurableAgent.recoverActiveRuns()` on each
   * agent that supports it (default-engine durable agents only — Inngest and
   * other externally-executed durable wrappers run their own recovery).
   *
   * Intended to be called once on server boot, concurrently with
   * `restartAllActiveWorkflowRuns()`. The deployer wires this up automatically
   * when `recovery.durableAgents` is set to `'auto'` in the Mastra config; you
   * can also call it directly if you need finer control (e.g. running it in a
   * cron, or gating it behind a leader election).
   *
   * Runs another instance still drives are skipped, not taken over, and
   * counted in `skipped`. Each is re-checked once that instance's claim could
   * have lapsed, so a run whose instance crashed is recovered without another
   * call. `shutdown()` cancels pending re-checks.
   *
   * Requires persistent storage — with an in-memory store there is nothing to
   * recover after a process restart, so this is a no-op and returns zeroed
   * counts.
   */
  public async recoverAllDurableAgents(): Promise<{
    agents: number;
    recovered: number;
    succeeded: number;
    failed: number;
    skipped: number;
  }> {
    if (!this.#storage) {
      this.#logger.debug('Cannot recover durable agents. Mastra storage is not initialized');
      return { agents: 0, recovered: 0, succeeded: 0, failed: 0, skipped: 0 };
    }

    const durableAgents: (Agent<any, any, any> | DurableAgentLike)[] = [];
    for (const agent of Object.values(this.#agents ?? {})) {
      if (agent && hasDurableExecution(agent)) {
        durableAgents.push(agent);
      }
    }

    if (durableAgents.length === 0) {
      return { agents: 0, recovered: 0, succeeded: 0, failed: 0, skipped: 0 };
    }

    this.#logger.debug(
      `Recovering active durable-agent runs across ${durableAgents.length} agent${durableAgents.length > 1 ? 's' : ''}`,
    );

    return this.#trackDurableRecovery(
      (async () => {
        let recovered = 0;
        let succeeded = 0;
        let failed = 0;
        let skipped = 0;

        await runWithConcurrency(durableAgents, DEFAULT_RESTART_CONCURRENCY, async agent => {
          if (this.#shuttingDown) return;
          try {
            const result = await agent.recoverActiveRuns();
            for (const run of result.recovered) {
              if (run.status === 'skipped') {
                skipped++;
                this.#scheduleDurableRecoveryRecheck(agent, run);
              } else {
                recovered++;
              }
            }
            succeeded += result.succeeded;
            failed += result.failed;
          } catch (error) {
            this.#logger.error('Failed to recover active runs for durable agent', {
              agentId: agent.id,
              error,
            });
          }
        });

        return { agents: durableAgents.length, recovered, succeeded, failed, skipped };
      })(),
    );
  }

  #trackDurableRecovery<T>(promise: Promise<T>): Promise<T> {
    this.#durableRecoveryRechecksInFlight.add(promise);
    const remove = () => this.#durableRecoveryRechecksInFlight.delete(promise);
    void promise.then(remove, remove);
    return promise;
  }

  /** @internal Bound waiting, not execution; shutdown must still drain the original attempt. */
  __awaitDurableRecoveryAttempt<T>(promise: Promise<T>, description: string): Promise<{ value: T } | undefined> {
    return this.#awaitBounded(
      this.#trackDurableRecovery(promise).then(value => ({ value })),
      DURABLE_RECOVERY_ATTEMPT_TIMEOUT_MS,
      description,
      `Durable recovery timed out after ${DURABLE_RECOVERY_ATTEMPT_TIMEOUT_MS}ms waiting for ${description}; the attempt continues in the background`,
    );
  }

  /**
   * Re-check skipped runs after a foreign claim could have lapsed or a
   * recovery wait timed out. Timed-out originals keep their ownership and
   * defer rechecks until settlement without starting duplicate executions.
   * A re-check that throws is retried with backoff; `failures` counts the
   * consecutive ones.
   */
  #scheduleDurableRecoveryRecheck(
    agent: Agent<any, any, any> | DurableAgentLike,
    run: { runId: string; retryAt?: number },
    failures = 0,
  ): void {
    if (run.retryAt === undefined || this.#shuttingDown) return;
    const key = JSON.stringify([agent.id, run.runId]);
    clearTimeout(this.#durableRecoveryRechecks.get(key));
    const delay = Math.max(0, run.retryAt - Date.now()) + Math.random() * DURABLE_RECOVERY_RECHECK_JITTER_MS;
    const timer = setTimeout(() => {
      this.#durableRecoveryRechecks.delete(key);
      const recheck = agent
        .recoverActiveRuns({ runId: run.runId })
        .then(result => {
          for (const next of result.recovered) {
            if (next.status === 'skipped') this.#scheduleDurableRecoveryRecheck(agent, next);
          }
        })
        .catch(error => {
          const context = { agentId: agent.id, runId: run.runId, error };
          if (failures >= DURABLE_RECOVERY_RECHECK_MAX_RETRIES) {
            this.#logger.error(
              'Failed to re-check durable agent run for recovery; leaving it for the next boot or a manual recover()',
              context,
            );
            return;
          }
          this.#logger.warn('Failed to re-check durable agent run for recovery; retrying', context);
          this.#scheduleDurableRecoveryRecheck(
            agent,
            { runId: run.runId, retryAt: Date.now() + DURABLE_RECOVERY_RECHECK_RETRY_BASE_MS * 2 ** failures },
            failures + 1,
          );
        })
        .finally(() => this.#durableRecoveryRechecksInFlight.delete(recheck));
      this.#durableRecoveryRechecksInFlight.add(recheck);
    }, delay);
    timer.unref?.();
    this.#durableRecoveryRechecks.set(key, timer);
  }

  /**
   * Returns all registered scorers as a record keyed by their IDs.
   *
   * @example Listing all scorers
   * ```typescript
   * import { HelpfulnessScorer, AccuracyScorer, RelevanceScorer } from '@mastra/scorers';
   *
   * const mastra = new Mastra({
   *   scorers: {
   *     helpfulness: new HelpfulnessScorer(),
   *     accuracy: new AccuracyScorer(),
   *     relevance: new RelevanceScorer()
   *   }
   * });
   *
   * const allScorers = mastra.listScorers();
   * console.log(Object.keys(allScorers)); // ['helpfulness', 'accuracy', 'relevance']
   *
   * // Check scorer configurations
   * for (const [id, scorer] of Object.entries(allScorers)) {
   *   console.log(`Scorer ${id}:`, scorer.id, scorer.name, scorer.description);
   * }
   * ```
   */
  public listScorers() {
    return this.#scorers;
  }

  /**
   * Adds a new scorer to the Mastra instance.
   *
   * This method allows dynamic registration of scorers after the Mastra instance
   * has been created.
   *
   * If a scorer with the same key already exists, this method leaves the existing
   * scorer registered and returns.
   *
   * @example
   * ```typescript
   * const mastra = new Mastra();
   * const newScorer = new MastraScorer({
   *   id: 'quality-scorer',
   *   name: 'Quality Scorer'
   * });
   * mastra.addScorer(newScorer); // Uses scorer.id as key
   * // or
   * mastra.addScorer(newScorer, 'customKey'); // Uses custom key
   * ```
   */
  public addScorer<S extends MastraScorer<any, any, any, any>>(
    scorer: S,
    key?: string,
    options?: { source?: DefinitionSource },
  ): void {
    if (!scorer) {
      throw createUndefinedPrimitiveError('scorer', scorer, key);
    }
    const scorerKey = key || scorer.id;
    const scorers = this.#scorers as Record<string, MastraScorer<any, any, any, any>>;
    if (scorers[scorerKey]) {
      return;
    }

    // Register Mastra instance with scorer to enable custom gateway access
    scorer.__registerMastra(this);

    // Set the source if provided
    if (options?.source) {
      scorer.source = options.source;
    }

    scorers[scorerKey] = scorer;
  }

  /**
   * Retrieves a registered scorer by its key.
   *
   * @template TScorerKey - The specific scorer key type from the registered scorers
   * @throws {MastraError} When the scorer with the specified key is not found
   *
   * @example Getting and using a scorer
   * ```typescript
   * import { HelpfulnessScorer, AccuracyScorer } from '@mastra/scorers';
   *
   * const mastra = new Mastra({
   *   scorers: {
   *     helpfulness: new HelpfulnessScorer({
   *       model: 'openai/gpt-4o',
   *       criteria: 'Rate how helpful this response is'
   *     }),
   *     accuracy: new AccuracyScorer({
   *       model: 'openai/gpt-5'
   *     })
   *   }
   * });
   *
   * // Get a specific scorer
   * const helpfulnessScorer = mastra.getScorer('helpfulness');
   * const score = await helpfulnessScorer.score({
   *   input: 'How do I reset my password?',
   *   output: 'You can reset your password by clicking the forgot password link.',
   *   expected: 'Detailed password reset instructions'
   * });
   *
   * console.log('Helpfulness score:', score);
   * ```
   */
  public getScorer<TScorerKey extends keyof TScorers>(key: TScorerKey): TScorers[TScorerKey] {
    const scorer = this.#scorers?.[key];
    if (!scorer) {
      const error = new MastraError({
        id: 'MASTRA_GET_SCORER_NOT_FOUND',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: `Scorer with ${String(key)} not found`,
      });
      this.#logger?.trackException(error);
      throw error;
    }
    return scorer;
  }

  /**
   * Retrieves a registered scorer by its name.
   *
   * This method searches through all registered scorers to find one with the specified name.
   * Unlike `getScorer()` which uses the registration key, this method uses the scorer's
   * internal name property.
   *
   * @throws {MastraError} When no scorer is found with the specified name
   *
   * @example Finding a scorer by name
   * ```typescript
   * import { HelpfulnessScorer } from '@mastra/scorers';
   *
   * const mastra = new Mastra({
   *   scorers: {
   *     myHelpfulnessScorer: new HelpfulnessScorer({
   *       name: 'helpfulness-evaluator',
   *       model: 'openai/gpt-5'
   *     })
   *   }
   * });
   *
   * // Find scorer by its internal name, not the registration key
   * const scorer = mastra.getScorerById('helpfulness-evaluator');
   * const score = await scorer.score({
   *   input: 'question',
   *   output: 'answer'
   * });
   * ```
   */
  public getScorerById<TScorerName extends keyof TScorers>(id: TScorers[TScorerName]['id']): TScorers[TScorerName] {
    for (const [_key, value] of Object.entries(this.#scorers ?? {})) {
      if (value.id === id || value?.name === id) {
        return value as TScorers[TScorerName];
      }
    }

    const error = new MastraError({
      id: 'MASTRA_GET_SCORER_BY_ID_NOT_FOUND',
      domain: ErrorDomain.MASTRA,
      category: ErrorCategory.USER,
      text: `Scorer with id ${String(id)} not found`,
    });
    this.#logger?.trackException(error);
    throw error;
  }

  /**
   * Removes a scorer from the Mastra instance by its key or ID.
   *
   * @param keyOrId - The scorer key or ID to remove
   * @returns true if a scorer was removed, false if no scorer was found
   */
  public removeScorer(keyOrId: string): boolean {
    const scorers = this.#scorers as Record<string, MastraScorer<any, any, any, any>> | undefined;
    if (!scorers) return false;

    // Try direct key lookup first
    if (scorers[keyOrId]) {
      const scorerId = scorers[keyOrId]?.id;
      delete scorers[keyOrId];
      // Clear from stored scorers cache to prevent stale data
      if (scorerId) {
        this.#storedScorersCache.delete(scorerId);
      }
      return true;
    }

    // Try finding by ID or name
    const key = Object.keys(scorers).find(k => scorers[k]?.id === keyOrId || scorers[k]?.name === keyOrId);
    if (key) {
      const scorerId = scorers[key]?.id;
      delete scorers[key];
      // Clear from stored scorers cache to prevent stale data
      if (scorerId) {
        this.#storedScorersCache.delete(scorerId);
      }
      return true;
    }

    return false;
  }

  // =========================================================================
  // Classifiers
  // =========================================================================

  /**
   * Returns all registered classifiers keyed by their registration key.
   */
  public listClassifiers() {
    return this.#classifiers;
  }

  /**
   * Adds a classifier to the Mastra instance.
   *
   * If a classifier with the same key already exists, this method leaves the existing
   * classifier registered and returns.
   *
   * @example
   * ```typescript
   * const mastra = new Mastra();
   * mastra.addClassifier(new Classifier({ id: 'safety', model })); // Uses classifier.id as key
   * mastra.addClassifier(new Classifier({ id: 'safety', model }), 'customKey');
   * ```
   */
  public addClassifier<C extends Classifier<any>>(classifier: C, key?: string): void {
    if (!classifier) {
      throw createUndefinedPrimitiveError('classifier', classifier, key);
    }
    const classifierKey = key || classifier.id;
    const classifiers = this.#classifiers as Record<string, Classifier<any>>;
    if (classifiers[classifierKey]) {
      return;
    }

    classifier.__registerMastra(this);
    classifiers[classifierKey] = classifier;
  }

  /**
   * Retrieves a registered classifier by its registration key.
   *
   * @throws {MastraError} When the classifier with the specified key is not found
   */
  public getClassifier<TClassifierKey extends keyof TClassifiers>(key: TClassifierKey): TClassifiers[TClassifierKey] {
    const classifier = this.#classifiers?.[key];
    if (!classifier) {
      const error = new MastraError({
        id: 'MASTRA_GET_CLASSIFIER_NOT_FOUND',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: `Classifier with ${String(key)} not found`,
        details: { status: 404 },
      });
      this.#logger?.trackException(error);
      throw error;
    }
    return classifier;
  }

  /**
   * Retrieves a registered classifier by its `id`, falling back to the registration key.
   *
   * @throws {MastraError} When no classifier is found with the specified id
   */
  public getClassifierById<TClassifierKey extends keyof TClassifiers>(
    id: TClassifiers[TClassifierKey]['id'],
  ): TClassifiers[TClassifierKey] {
    for (const [key, value] of Object.entries(this.#classifiers ?? {})) {
      if (value.id === id || key === id) {
        return value as TClassifiers[TClassifierKey];
      }
    }

    const error = new MastraError({
      id: 'MASTRA_GET_CLASSIFIER_BY_ID_NOT_FOUND',
      domain: ErrorDomain.MASTRA,
      category: ErrorCategory.USER,
      text: `Classifier with id ${String(id)} not found`,
      details: { status: 404 },
    });
    this.#logger?.trackException(error);
    throw error;
  }

  /**
   * Removes a classifier from the Mastra instance by its key or id.
   *
   * @returns true if a classifier was removed, false if no classifier was found
   */
  public removeClassifier(keyOrId: string): boolean {
    const classifiers = this.#classifiers as Record<string, Classifier<any>> | undefined;
    if (!classifiers) return false;

    if (classifiers[keyOrId]) {
      delete classifiers[keyOrId];
      return true;
    }

    const key = Object.keys(classifiers).find(k => classifiers[k]?.id === keyOrId);
    if (key) {
      delete classifiers[key];
      return true;
    }

    return false;
  }

  // =========================================================================
  // Prompt Blocks
  // =========================================================================

  /**
   * Returns all registered prompt blocks.
   */
  public listPromptBlocks(): Record<string, StorageResolvedPromptBlockType> {
    return this.#promptBlocks;
  }

  /**
   * Registers a prompt block in the Mastra instance's runtime registry.
   *
   * @param promptBlock - The resolved prompt block to register
   * @param key - Optional registration key (defaults to promptBlock.id)
   */
  public addPromptBlock(promptBlock: StorageResolvedPromptBlockType, key?: string): void {
    const blockKey = key || promptBlock.id;
    if (this.#promptBlocks[blockKey]) {
      return;
    }
    this.#promptBlocks[blockKey] = promptBlock;
  }

  /**
   * Retrieves a registered prompt block by its key.
   *
   * @throws {MastraError} When the prompt block with the specified key is not found
   */
  public getPromptBlock(key: string): StorageResolvedPromptBlockType {
    const block = this.#promptBlocks[key];
    if (!block) {
      throw new MastraError({
        id: 'MASTRA_GET_PROMPT_BLOCK_NOT_FOUND',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: `Prompt block with key ${key} not found`,
      });
    }
    return block;
  }

  /**
   * Retrieves a registered prompt block by its ID.
   *
   * @throws {MastraError} When no prompt block is found with the specified ID
   */
  public getPromptBlockById(id: string): StorageResolvedPromptBlockType {
    for (const [, block] of Object.entries(this.#promptBlocks)) {
      if (block.id === id) {
        return block;
      }
    }

    throw new MastraError({
      id: 'MASTRA_GET_PROMPT_BLOCK_BY_ID_NOT_FOUND',
      domain: ErrorDomain.MASTRA,
      category: ErrorCategory.USER,
      text: `Prompt block with id ${id} not found`,
    });
  }

  /**
   * Removes a prompt block from the Mastra instance by its key or ID.
   *
   * @param keyOrId - The prompt block key or ID to remove
   * @returns true if a prompt block was removed, false if not found
   */
  public removePromptBlock(keyOrId: string): boolean {
    if (this.#promptBlocks[keyOrId]) {
      delete this.#promptBlocks[keyOrId];
      return true;
    }

    const key = Object.keys(this.#promptBlocks).find(k => this.#promptBlocks[k]?.id === keyOrId);
    if (key) {
      delete this.#promptBlocks[key];
      return true;
    }

    return false;
  }

  /**
   * Retrieves a specific tool by registration key.
   *
   * @throws {MastraError} When the specified tool is not found
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   tools: {
   *     calculator: calculatorTool,
   *     weather: weatherTool
   *   }
   * });
   *
   * const tool = mastra.getTool('calculator');
   * ```
   */
  public getTool<TToolName extends keyof TTools>(name: TToolName): TTools[TToolName] {
    if (!this.#tools || !this.#tools[name]) {
      const error = new MastraError({
        id: 'MASTRA_GET_TOOL_BY_NAME_NOT_FOUND',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: `Tool with name ${String(name)} not found`,
        details: {
          status: 404,
          toolName: String(name),
          tools: Object.keys(this.#tools ?? {}).join(', '),
        },
      });
      this.#logger?.trackException(error);
      throw error;
    }
    return this.#tools[name];
  }

  /**
   * Retrieves a specific tool by its ID.
   *
   * @throws {MastraError} When the specified tool is not found
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   tools: {
   *     calculator: calculatorTool
   *   }
   * });
   *
   * const tool = mastra.getToolById('calculator-tool-id');
   * ```
   */
  public getToolById<TToolName extends keyof TTools>(id: TTools[TToolName]['id']): TTools[TToolName] {
    const allTools = this.#tools;

    if (!allTools) {
      throw new MastraError({
        id: 'MASTRA_GET_TOOL_BY_ID_NOT_FOUND',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: `Tool with id ${id} not found`,
      });
    }
    // First try to find by internal ID
    for (const tool of Object.values(allTools)) {
      if (tool.id === id) {
        return tool as TTools[TToolName];
      }
    }

    // Fallback to searching by registration key
    const toolByKey = allTools[id];
    if (toolByKey) {
      return toolByKey as TTools[TToolName];
    }

    const error = new MastraError({
      id: 'MASTRA_GET_TOOL_BY_ID_NOT_FOUND',
      domain: ErrorDomain.MASTRA,
      category: ErrorCategory.USER,
      text: `Tool with id ${id} not found`,
      details: {
        status: 404,
        toolId: String(id),
        tools: Object.keys(allTools).join(', '),
      },
    });
    this.#logger?.trackException(error);
    throw error;
  }

  /**
   * Lists all configured tools.
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   tools: {
   *     calculator: calculatorTool,
   *     weather: weatherTool
   *   }
   * });
   *
   * const tools = mastra.listTools();
   * Object.entries(tools || {}).forEach(([name, tool]) => {
   *   console.log(`Tool "${name}":`, tool.id);
   * });
   * ```
   */
  public listTools(): TTools | undefined {
    return this.#tools;
  }

  /**
   * Adds a new tool to the Mastra instance.
   *
   * This method allows dynamic registration of tools after the Mastra instance
   * has been created.
   *
   * If a tool with the same key already exists, this method leaves the existing
   * tool registered and returns without an error. The new tool is not added.
   *
   * @throws {MastraError} When the tool is undefined
   *
   * @example
   * ```typescript
   * const mastra = new Mastra();
   * const newTool = createTool({
   *   id: 'calculator-tool',
   *   description: 'Performs calculations'
   * });
   * mastra.addTool(newTool); // Uses tool.id as key
   * // or
   * mastra.addTool(newTool, 'customKey'); // Uses custom key
   * ```
   */
  public addTool<T extends ToolAction<any, any, any, any>>(tool: T, key?: string): void {
    if (!tool) {
      throw createUndefinedPrimitiveError('tool', tool, key);
    }
    const toolKey = key || tool.id;
    const tools = this.#tools as Record<string, ToolAction<any, any, any, any>>;
    if (tools[toolKey]) {
      return;
    }

    tools[toolKey] = tool;

    // If the background-task manager has already initialized, register the
    // newly-added tool with its static registry so cross-process workers can
    // resolve dispatches for it. If init hasn't happened yet, the registry
    // will be populated wholesale in #ensureBackgroundTaskManager().
    if (this.#backgroundTaskManager) {
      this.#registerToolWithBackgroundManager(toolKey, tool);
    }
  }

  /**
   * Removes a tool from the Mastra instance by its registration key.
   *
   * Also unregisters the tool's static executor from the background task
   * manager, if one was registered.
   *
   * @returns `true` if a tool was removed, `false` if no tool was registered under the key
   *
   * @example
   * ```typescript
   * mastra.removeTool('calculator-tool');
   * ```
   */
  public removeTool(key: string): boolean {
    const tools = this.#tools as Record<string, ToolAction<any, any, any, any>>;
    if (!tools[key]) {
      return false;
    }
    delete tools[key];
    this.#backgroundTaskManager?.unregisterStaticExecutor(key);
    return true;
  }

  /**
   * Retrieves a specific processor by registration key.
   *
   * @throws {MastraError} When the specified processor is not found
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   processors: {
   *     validator: validatorProcessor,
   *     transformer: transformerProcessor
   *   }
   * });
   *
   * const processor = mastra.getProcessor('validator');
   * ```
   */
  public getProcessor<TProcessorName extends keyof TProcessors>(name: TProcessorName): TProcessors[TProcessorName] {
    if (!this.#processors || !this.#processors[name]) {
      const error = new MastraError({
        id: 'MASTRA_GET_PROCESSOR_BY_NAME_NOT_FOUND',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: `Processor with name ${String(name)} not found`,
        details: {
          status: 404,
          processorName: String(name),
          processors: Object.keys(this.#processors ?? {}).join(', '),
        },
      });
      this.#logger?.trackException(error);
      throw error;
    }
    return this.#processors[name];
  }

  /**
   * Retrieves a specific processor by its ID.
   *
   * @throws {MastraError} When the specified processor is not found
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   processors: {
   *     validator: validatorProcessor
   *   }
   * });
   *
   * const processor = mastra.getProcessorById('validator-processor-id');
   * ```
   */
  public getProcessorById<TProcessorName extends keyof TProcessors>(
    id: TProcessors[TProcessorName]['id'],
  ): TProcessors[TProcessorName] {
    const allProcessors = this.#processors;

    if (!allProcessors) {
      throw new MastraError({
        id: 'MASTRA_GET_PROCESSOR_BY_ID_NOT_FOUND',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: `Processor with id ${id} not found`,
      });
    }

    // First try to find by internal ID
    for (const processor of Object.values(allProcessors)) {
      if (processor.id === id) {
        return processor as TProcessors[TProcessorName];
      }
    }

    // Fallback to searching by registration key
    const processorByKey = allProcessors[id];
    if (processorByKey) {
      return processorByKey as TProcessors[TProcessorName];
    }

    const error = new MastraError({
      id: 'MASTRA_GET_PROCESSOR_BY_ID_NOT_FOUND',
      domain: ErrorDomain.MASTRA,
      category: ErrorCategory.USER,
      text: `Processor with id ${id} not found`,
      details: {
        status: 404,
        processorId: String(id),
        processors: Object.keys(allProcessors).join(', '),
      },
    });
    this.#logger?.trackException(error);
    throw error;
  }

  /**
   * Lists all configured processors.
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   processors: {
   *     validator: validatorProcessor,
   *     transformer: transformerProcessor
   *   }
   * });
   *
   * const processors = mastra.listProcessors();
   * Object.entries(processors || {}).forEach(([name, processor]) => {
   *   console.log(`Processor "${name}":`, processor.id);
   * });
   * ```
   */
  public listProcessors(): TProcessors | undefined {
    return this.#processors;
  }

  /**
   * Adds a new processor to the Mastra instance.
   *
   * This method allows dynamic registration of processors after the Mastra instance
   * has been created.
   *
   * @throws {MastraError} When a processor with the same key already exists
   *
   * @example
   * ```typescript
   * const mastra = new Mastra();
   * const newProcessor = {
   *   id: 'text-processor',
   *   processInput: async (messages) => messages
   * };
   * mastra.addProcessor(newProcessor); // Uses processor.id as key
   * // or
   * mastra.addProcessor(newProcessor, 'customKey'); // Uses custom key
   * ```
   */
  public addProcessor<P extends Processor>(processor: P, key?: string): void {
    if (!processor) {
      throw createUndefinedPrimitiveError('processor', processor, key);
    }
    // Register Mastra with every processor instance, even when another processor already uses its key.
    if (typeof processor.__registerMastra === 'function') {
      processor.__registerMastra(this);
    }

    const processorKey = key || processor.id;
    const processors = this.#processors as Record<string, Processor>;
    if (processors[processorKey]) {
      return;
    }

    processors[processorKey] = processor;
  }

  /**
   * Registers a processor configuration with agent context.
   * This tracks which agents use which processors with what configuration.
   *
   * @param processor - The processor instance
   * @param agentId - The ID of the agent that uses this processor
   * @param type - Whether this is an input or output processor
   * @param source - Where the agent is defined. Configurations of stored agents stay marked as stored, so they can
   *   be told apart from code agents' configurations after the stored agent is gone.
   */
  public addProcessorConfiguration(
    processor: Processor,
    agentId: string,
    type: 'input' | 'output',
    source?: DefinitionSource,
  ): void {
    const processorId = processor.id;
    if (!this.#processorConfigurations.has(processorId)) {
      this.#processorConfigurations.set(processorId, []);
    }
    const configs = this.#processorConfigurations.get(processorId)!;

    // Check if this exact configuration already exists
    const existing = configs.find(c => c.agentId === agentId && c.type === type);
    if (!existing) {
      configs.push({ processor, agentId, type, ...(source && { source }) });
    } else if (source === 'stored') {
      existing.source = 'stored';
    }
  }

  /**
   * Gets all processor configurations for a specific processor ID.
   *
   * @param processorId - The ID of the processor
   * @returns Array of configurations with agent context
   */
  public getProcessorConfigurations(
    processorId: string,
  ): Array<{ processor: Processor; agentId: string; type: 'input' | 'output'; source?: DefinitionSource }> {
    return this.#processorConfigurations.get(processorId) || [];
  }

  /**
   * Gets all processor configurations.
   *
   * @returns Map of processor IDs to their configurations
   */
  public listProcessorConfigurations(): Map<
    string,
    Array<{ processor: Processor; agentId: string; type: 'input' | 'output'; source?: DefinitionSource }>
  > {
    return this.#processorConfigurations;
  }

  /** Retrieves a registered Knowledge instance by its application key. */
  public getKnowledge<TKnowledgeKey extends keyof TKnowledge>(key: TKnowledgeKey): TKnowledge[TKnowledgeKey] {
    const knowledge = this.#knowledge[key];
    if (!knowledge) {
      const error = new MastraError({
        id: 'MASTRA_GET_KNOWLEDGE_BY_KEY_NOT_FOUND',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: `Knowledge with key ${String(key)} not found`,
        details: {
          status: 404,
          knowledgeKey: String(key),
          availableKeys: Object.keys(this.#knowledge).join(', '),
        },
      });
      this.#logger?.trackException(error);
      throw error;
    }
    return knowledge;
  }

  /** Returns all registered Knowledge instances keyed by application key. */
  public listKnowledge(): TKnowledge {
    // A copy, so callers cannot swap an entry past addKnowledge()'s shared-backend check.
    return { ...this.#knowledge };
  }

  /** Registers a Knowledge instance without initializing its storage. */
  public addKnowledge<K extends Knowledge>(knowledge: K, key?: string): void {
    if (!knowledge) {
      throw createUndefinedPrimitiveError('knowledge', knowledge, key);
    }

    const knowledgeKey = key ?? knowledge.id;
    const registry = this.#knowledge as Record<string, Knowledge>;
    if (registry[knowledgeKey]) {
      throw new MastraError({
        id: 'MASTRA_ADD_KNOWLEDGE_DUPLICATE_KEY',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: `Knowledge with key ${knowledgeKey} is already registered`,
        details: { status: 409, knowledgeKey },
      });
    }
    if (
      Object.values(registry).some(
        instance =>
          (!knowledge.hasOwnStorage && !instance.hasOwnStorage) ||
          knowledge.__sharesStorageWith(instance) ||
          (!knowledge.hasOwnStorage &&
            this.#storageSource !== undefined &&
            instance.__usesStorage(this.#storageSource)),
      )
    ) {
      throw new MastraError({
        id: 'MASTRA_ADD_KNOWLEDGE_SHARED_STORAGE',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: 'Knowledge instances cannot share a storage backend. Configure separate storage on named instances to preserve isolation.',
        details: { status: 409, knowledgeKey },
      });
    }

    knowledge.__setLogger(this.#logger);
    knowledge.__registerMastra(this);
    if (!knowledge.hasOwnStorage && this.#storage) {
      knowledge.setStorage(this.#storage, this.#storageSource);
    }
    registry[knowledgeKey] = knowledge;
  }

  /**
   * Retrieves a registered memory instance by its registration key.
   *
   * @throws {MastraError} When the memory instance with the specified key is not found
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   memory: {
   *     chat: new Memory({ storage })
   *   }
   * });
   *
   * const chatMemory = mastra.getMemory('chat');
   * ```
   */
  public getMemory<TMemoryName extends keyof TMemory>(name: TMemoryName): TMemory[TMemoryName] {
    if (!this.#memory || !this.#memory[name]) {
      const error = new MastraError({
        id: 'MASTRA_GET_MEMORY_BY_KEY_NOT_FOUND',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: `Memory with key ${String(name)} not found`,
        details: {
          status: 404,
          memoryKey: String(name),
          memory: Object.keys(this.#memory ?? {}).join(', '),
        },
      });
      this.#logger?.trackException(error);
      throw error;
    }
    return this.#memory[name];
  }

  /**
   * Retrieves a registered memory instance by its ID.
   *
   * Searches through all registered memory instances and returns the one whose ID matches.
   *
   * @throws {MastraError} When no memory instance with the specified ID is found
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   memory: {
   *     chat: new Memory({ id: 'chat-memory', storage })
   *   }
   * });
   *
   * const memory = mastra.getMemoryById('chat-memory');
   * ```
   */
  public getMemoryById(id: string): MastraMemory {
    const allMemory = this.#memory;
    if (allMemory) {
      for (const [, memory] of Object.entries(allMemory)) {
        if (memory.id === id) {
          return memory;
        }
      }
    }

    const error = new MastraError({
      id: 'MASTRA_GET_MEMORY_BY_ID_NOT_FOUND',
      domain: ErrorDomain.MASTRA,
      category: ErrorCategory.USER,
      text: `Memory with id ${id} not found`,
      details: {
        status: 404,
        memoryId: id,
        availableIds: Object.values(allMemory ?? {})
          .map(m => m.id)
          .join(', '),
      },
    });
    this.#logger?.trackException(error);
    throw error;
  }

  /**
   * Returns all registered memory instances as a record keyed by their names.
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   memory: {
   *     chat: new Memory({ storage }),
   *     longTerm: new Memory({ storage })
   *   }
   * });
   *
   * const allMemory = mastra.listMemory();
   * console.log(Object.keys(allMemory)); // ['chat', 'longTerm']
   * ```
   */
  public listMemory(): TMemory | undefined {
    return this.#memory;
  }

  /**
   * Adds a new memory instance to the Mastra instance.
   *
   * This method allows dynamic registration of memory instances after the Mastra instance
   * has been created.
   *
   * @example
   * ```typescript
   * const mastra = new Mastra();
   * const chatMemory = new Memory({
   *   id: 'chat-memory',
   *   storage: mastra.getStorage()
   * });
   * mastra.addMemory(chatMemory); // Uses memory.id as key
   * // or
   * mastra.addMemory(chatMemory, 'customKey'); // Uses custom key
   * ```
   */
  public addMemory<M extends MastraMemory>(memory: M, key?: string): void {
    if (!memory) {
      throw createUndefinedPrimitiveError('memory', memory, key);
    }
    const memoryKey = key || memory.id;
    const memoryRegistry = this.#memory as Record<string, MastraMemory>;
    if (memoryRegistry[memoryKey]) {
      return;
    }

    memory.__registerMastra(this);
    if (!memory.hasOwnStorage) {
      const storage = this.getStorage();
      if (storage) {
        memory.setStorage(storage);
      }
    }

    memoryRegistry[memoryKey] = memory;
  }

  /**
   * Internal method called when a memory registers with this Mastra instance, whether through the
   * registry or an agent resolving it, so `shutdown()` can wait for its background work.
   * @internal
   */
  __trackMemoryInUse(memory: MastraMemory): void {
    if (this.#memoriesInUseSeen.has(memory)) return;
    this.#memoriesInUseSeen.add(memory);
    this.#memoriesInUse.add(new WeakRef(memory));
    if (this.#memoriesInUse.size >= this.#memoriesInUsePruneAt) {
      for (const ref of this.#memoriesInUse) {
        if (!ref.deref()) this.#memoriesInUse.delete(ref);
      }
      this.#memoriesInUsePruneAt = Math.max(64, this.#memoriesInUse.size * 2);
    }
  }

  /**
   * Wait, until `deadline`, for the background work of every memory this instance has seen. Memories
   * first used while waiting are joined too. A rejection is logged and does not stop the others.
   */
  async #settleMemories(deadline: number): Promise<void> {
    const joined = new WeakSet<MastraMemory>();
    for (;;) {
      const pending: MastraMemory[] = [];
      for (const ref of this.#memoriesInUse) {
        const memory = ref.deref();
        if (memory && !joined.has(memory)) pending.push(memory);
      }
      if (pending.length === 0) return;
      pending.forEach(memory => joined.add(memory));
      const settled = await this.#awaitBounded(
        Promise.all(
          pending.map(memory =>
            Promise.resolve()
              .then(() => memory.settled())
              .catch(error => {
                this.#logger?.error('Memory background work failed during shutdown', { memoryId: memory.id, error });
              }),
          ),
        ),
        Math.max(0, deadline - Date.now()),
        `background work of ${pending.length} memory instance(s)`,
      );
      if (!settled) return;
    }
  }

  /**
   * Returns all registered workflows as a record keyed by their IDs.
   *
   * @example Listing all workflows
   * ```typescript
   * const mastra = new Mastra({
   *   workflows: {
   *     dataProcessor: createWorkflow({...}).commit(),
   *     emailSender: createWorkflow({...}).commit(),
   *     reportGenerator: createWorkflow({...}).commit()
   *   }
   * });
   *
   * const allWorkflows = mastra.listWorkflows();
   * console.log(Object.keys(allWorkflows)); // ['dataProcessor', 'emailSender', 'reportGenerator']
   *
   * // Execute all workflows with sample data
   * for (const [id, workflow] of Object.entries(allWorkflows)) {
   *   console.log(`Workflow ${id}:`, workflow.name);
   *   // const result = await workflow.execute(sampleData);
   * }
   * ```
   */
  public listWorkflows(props: { serialized?: boolean } = {}): Record<string, Workflow> {
    const workflows = Object.fromEntries(
      Object.entries(this.#workflows).filter(([key]) => !this.#hiddenWorkflowKeys.has(key)),
    ) as Record<string, Workflow>;

    if (props.serialized) {
      return Object.entries(workflows).reduce((acc, [k, v]) => {
        return {
          ...acc,
          [k]: { name: v.name },
        };
      }, {});
    }
    return workflows;
  }

  /**
   * Removes a workflow from the Mastra instance by its key or ID.
   * Used when dynamic workflows are updated/deleted so subsequent saves can
   * re-register the same id cleanly.
   *
   * Note: this only clears the live in-process registration. In-flight runs
   * are unaffected (they capture stepFlow at start time). Static workflow
   * scorers stay registered (matching removeAgent/removeTool behavior).
   *
   * @param keyOrId - The workflow key or ID to remove
   * @returns true if a workflow was removed, false if no workflow was found
   *
   * @example
   * ```typescript
   * // Remove by key
   * mastra.removeWorkflow('myWorkflow');
   *
   * // Remove by ID
   * mastra.removeWorkflow('workflow-123');
   * ```
   */
  public removeWorkflow(keyOrId: string): boolean {
    const workflows = this.#workflows as Record<string, AnyWorkflow>;

    if (workflows[keyOrId]) {
      delete workflows[keyOrId];
      this.#hiddenWorkflowKeys.delete(keyOrId);
      return true;
    }

    const key = Object.keys(workflows).find(k => workflows[k]?.id === keyOrId);
    if (key) {
      delete workflows[key];
      this.#hiddenWorkflowKeys.delete(key);
      return true;
    }

    return false;
  }

  /**
   * Returns how a workflow was registered — `'code'` for statically declared
   * or `addWorkflow()`-added workflows, `'dynamic'` for anything added via
   * `addDynamicWorkflow()` (either at boot or through the HTTP/SDK surface).
   * Returns `undefined` if no workflow is registered under that key/id.
   *
   * Reads `workflow.origin`, which is set to `'dynamic'` by `rehydrateWorkflow`
   * at construction time and defaults to `'code'` otherwise. Used by the HTTP
   * layer to surface a visual distinction (e.g. a "Dynamic" badge in Studio).
   */
  public getWorkflowOrigin(keyOrId: string): 'code' | 'dynamic' | undefined {
    const workflows = this.#workflows as Record<string, AnyWorkflow>;
    const workflow = workflows[keyOrId] ?? Object.values(workflows).find(wf => wf?.id === keyOrId);
    return workflow?.origin;
  }

  /**
   * Adds a new workflow to the Mastra instance.
   *
   * This method allows dynamic registration of workflows after the Mastra instance
   * has been created. The workflow will be initialized with Mastra and primitives.
   *
   * @throws {MastraError} When a workflow with the same key already exists
   *
   * @example
   * ```typescript
   * const mastra = new Mastra();
   * const newWorkflow = createWorkflow({
   *   id: 'data-pipeline',
   *   name: 'Data Pipeline'
   * }).commit();
   * mastra.addWorkflow(newWorkflow); // Uses workflow.id as key
   * // or
   * mastra.addWorkflow(newWorkflow, 'customKey'); // Uses custom key
   * ```
   */
  public addWorkflow(workflow: AnyWorkflow, key?: string): void {
    if (!workflow) {
      throw createUndefinedPrimitiveError('workflow', workflow, key);
    }
    const workflowKey = key || workflow.id;
    const workflows = this.#workflows as Record<string, AnyWorkflow>;
    if (workflows[workflowKey]) {
      return;
    }

    // The Mastra scheduler only dispatches default and evented workflows. A
    // `schedule` on any other engine is ignored so it can't double-fire next
    // to that engine's own scheduling.
    const hasSchedule = collectWorkflowScheduleConfigs(workflow).length > 0;
    if (!runsOnMastraScheduler(workflow) && readWorkflowScheduleConfigs(workflow).length > 0) {
      this.#logger?.warn(
        `Workflow "${workflow.id}" declares \`schedule\` but runs on the ${workflow.engineType} engine; the Mastra scheduler only fires default and evented workflows. Use the engine's native scheduling (Inngest \`cron\`).`,
        { workflowId: workflow.id, engineType: workflow.engineType },
      );
    }

    // Initialize the workflow with Mastra and primitives
    workflow.__registerMastra(this);
    workflow.__registerPrimitives({
      logger: this.getLogger(),
      storage: this.getStorage(),
    });
    if (!workflow.committed) {
      workflow.commit();
    }
    workflows[workflowKey] = workflow;

    this.registerStaticWorkflowScorers(workflow);

    // If a schedule is declared, mark the flag and register into the
    // running scheduler worker (if already started).
    if (hasSchedule) {
      this.#hasScheduledWorkflow = true;
      const worker = this.#findSchedulerWorker();
      if (worker?.scheduler) {
        void (async () => {
          try {
            const schedulesStore = await this.#storage?.getStore('schedules');
            if (!schedulesStore) return;
            await this.registerDeclarativeSchedules(schedulesStore);
          } catch (error) {
            this.#logger?.error('Failed to register declarative schedule for workflow', {
              workflowId: workflow.id,
              error,
            });
          }
        })();
      }
      // SchedulerWorker.init() registers this schedule when the scheduler starts.
    }
  }

  #replaceDynamicWorkflow(workflow: AnyWorkflow, key: string): void {
    workflow.__registerMastra(this);
    workflow.__registerPrimitives({
      logger: this.getLogger(),
      storage: this.getStorage(),
    });
    if (!workflow.committed) {
      workflow.commit();
    }

    (this.#workflows as Record<string, AnyWorkflow>)[key] = workflow;
    this.#hiddenWorkflowKeys.delete(key);
    this.registerStaticWorkflowScorers(workflow);
    if (collectWorkflowScheduleConfigs(workflow).length > 0) {
      this.#hasScheduledWorkflow = true;
    }
    // Declarative schedule (re-)registration happens in addDynamicWorkflows()
    // after definition persistence succeeds, so a persistence failure can't
    // leave schedule rows reflecting a rolled-back registry.
  }

  /**
   * Flattens this instance's registries into the index the dynamic-workflow
   * validation core resolves references and schemas against. Registered keys
   * and canonical ids both count as valid references. Schemas are converted
   * best-effort — an unconvertible schema degrades to "unknown", never to a
   * false incompatibility. Agents stay presence-only: their `{ prompt }`
   * input default lives in schema-flow itself.
   */
  #buildWorkflowRegistryIndex(): WorkflowRegistryIndex {
    const agents: Record<string, WorkflowRegistrySchemas> = {};
    for (const [key, agent] of Object.entries(this.listAgents() ?? {})) {
      agents[key] = {};
      agents[agent.id] = {};
    }
    const tools: Record<string, WorkflowRegistrySchemas> = {};
    for (const [key, tool] of Object.entries(this.listTools() ?? {})) {
      const schemas: WorkflowRegistrySchemas = {
        inputSchema: toJsonSchemaOrUndefined(tool.inputSchema),
        outputSchema: toJsonSchemaOrUndefined(tool.outputSchema),
      };
      tools[key] = schemas;
      tools[tool.id] = schemas;
    }
    const classifiers: NonNullable<WorkflowRegistryIndex['classifiers']> = {};
    const refusedAnswerDescription =
      "When the model refuses the question, the answer is { type: 'refusal' } with no choice, score, probability, or probabilities.";
    for (const [key, classifier] of Object.entries(this.listClassifiers() ?? {})) {
      const questions = classifier.questions
        ? Object.fromEntries(
            Object.entries(classifier.questions as ClassifierQuestions).map(([questionId, question]) => [
              questionId,
              question.type === 'choice'
                ? { type: 'choice' as const, choices: Object.keys(question.criteria) }
                : question.type === 'score'
                  ? { type: 'score' as const, min: 0, max: question.criteria.length - 1 }
                  : { type: 'boolean' as const },
            ]),
          )
        : undefined;
      // A decision model may refuse any question. A refused answer is `{ type: 'refusal' }`
      // with no payload fields, so only `type` is required.
      const answerProperties = questions
        ? Object.fromEntries(
            Object.entries(questions).map(([questionId, question]) => [
              questionId,
              question.type === 'choice'
                ? {
                    type: 'object',
                    properties: {
                      type: { type: 'string', enum: ['choice', 'refusal'] },
                      choice: { type: 'string', enum: question.choices },
                      probabilities: {
                        type: 'object',
                        properties: Object.fromEntries(question.choices.map(choice => [choice, { type: 'number' }])),
                        additionalProperties: false,
                      },
                    },
                    required: ['type'],
                    description: refusedAnswerDescription,
                  }
                : question.type === 'score'
                  ? {
                      type: 'object',
                      properties: {
                        type: { type: 'string', enum: ['score', 'refusal'] },
                        score: { type: 'number', minimum: question.min, maximum: question.max },
                        probabilities: {
                          type: 'object',
                          properties: Object.fromEntries(
                            Array.from({ length: question.max - question.min + 1 }, (_, index) => [
                              String(question.min + index),
                              { type: 'number' },
                            ]),
                          ),
                          additionalProperties: false,
                        },
                      },
                      required: ['type'],
                      description: refusedAnswerDescription,
                    }
                  : {
                      type: 'object',
                      properties: {
                        type: { type: 'string', enum: ['boolean', 'refusal'] },
                        probability: { type: 'number', minimum: 0, maximum: 1 },
                      },
                      required: ['type'],
                      description: refusedAnswerDescription,
                    },
            ]),
          )
        : {};
      const schemas = {
        inputSchema: {},
        outputSchema: {
          type: 'object',
          properties: {
            answers: { type: 'object', properties: answerProperties, required: Object.keys(answerProperties) },
            usage: { type: 'object' },
          },
          required: ['answers', 'usage'],
        },
        questions,
      };
      classifiers[key] = schemas;
      classifiers[classifier.id] = schemas;
    }
    const workflows: Record<string, WorkflowRegistrySchemas> = {};
    for (const [key, workflow] of Object.entries(this.#workflows as Record<string, AnyWorkflow>)) {
      const schemas: WorkflowRegistrySchemas = {
        inputSchema: toJsonSchemaOrUndefined(workflow.inputSchema),
        outputSchema: toJsonSchemaOrUndefined(workflow.outputSchema),
      };
      workflows[key] = schemas;
      workflows[workflow.id] = schemas;
    }
    return { agents, tools, classifiers, workflows };
  }

  /**
   * Persist a static workflow definition to storage and live-register it on
   * this Mastra instance so it becomes immediately runnable. The same path is
   * used by `loadDynamicWorkflows()` at boot to re-materialize previously saved
   * workflows.
   *
   * @example
   * ```typescript
   * await mastra.addDynamicWorkflow({
   *   id: 'cli-weather-v1',
   *   inputSchema:  { type: 'object', properties: { location: { type: 'string' } }, required: ['location'] },
   *   outputSchema: { type: 'object', properties: { report:   { type: 'string' } }, required: ['report'] },
   *   graph: [...],
   * });
   *
   * const run = await mastra.getWorkflow('cli-weather-v1').createRun();
   * await run.start({ inputData: { location: 'Helsinki' } });
   * ```
   */
  public async addDynamicWorkflow(def: DynamicWorkflowGraph | WorkflowBuilderDefinitionInput): Promise<void> {
    await this.addDynamicWorkflows([def]);
  }

  /**
   * Persist and live-register a set of dynamic workflow definitions that depend
   * on each other — typically a root workflow plus the helper workflows it
   * nests, none of which exist yet.
   *
   * The bundle is validated as a unit: references resolve against this
   * instance's registries UNION the bundle's own ids, so a root may nest a
   * helper being introduced in the same call. Members are then hydrated in
   * dependency order, since hydration resolves nested workflows through the
   * live registry.
   *
   * Failure semantics — a rejected bundle registers nothing:
   * - Duplicate ids, invalid members, and dependency cycles are all detected
   *   before anything is mutated.
   * - If hydration or persistence fails partway, the in-memory registry is
   *   restored to its prior state.
   * - Storage writes happen last. A storage-level failure mid-bundle is the
   *   one residual window where rows can be partially written; the registry is
   *   still rolled back, and the orphaned rows are inert until the next boot.
   *
   * `addDynamicWorkflow()` is the single-member case.
   *
   * @example
   * ```typescript
   * await mastra.addDynamicWorkflows([
   *   { id: 'lookup-first-customer', ... },  // helper — order is derived, not assumed
   *   { id: 'parallel-customer-lookup', ... }, // root, nests the helper above
   * ]);
   * ```
   */
  public async addDynamicWorkflows(
    defs: readonly (DynamicWorkflowGraph | WorkflowBuilderDefinitionInput)[],
  ): Promise<void> {
    if (defs.length === 0) return;

    const seen = new Set<string>();
    for (const def of defs) {
      if (seen.has(def.id)) {
        throw new Error(
          `Dynamic workflow bundle contains more than one definition with id "${def.id}". Ids must be unique within a bundle.`,
        );
      }
      seen.add(def.id);
    }

    // Save-path is strict (boot-time load is lenient — see #loadDynamicWorkflows).
    // Normalization coerces the wire shape; one validation call per member
    // covers structure, JSON-Schema keywords, references, and schema-flow.
    const members = defs.map(def => ({
      normalized: normalizeWorkflowBuilderDefinition({
        id: def.id,
        description: def.description,
        metadata: def.metadata,
        inputSchema: def.inputSchema,
        outputSchema: def.outputSchema,
        stateSchema: def.stateSchema,
        requestContextSchema: def.requestContextSchema,
        graph: def.graph,
        schedule: def.schedule,
      }),
    }));

    // Members may nest each other, so the index every member validates against
    // is the live registries plus the bundle itself — not the registry alone.
    const index = this.#buildWorkflowRegistryIndex();
    const bundleIds = new Set(members.map(member => member.normalized.id));
    for (const { normalized } of members) {
      (index.workflows ??= {})[normalized.id] = {
        inputSchema: normalized.inputSchema,
        outputSchema: normalized.outputSchema,
      } as WorkflowRegistrySchemas;
    }
    for (const { normalized } of members) {
      assertValidDynamicWorkflow(normalized, index);
    }

    // Hydration resolves nested workflows through the live registry, so a
    // member cannot be hydrated before the bundle members it nests.
    const ordered: typeof members = [];
    const remaining = new Map(members.map(member => [member.normalized.id, member] as const));
    const hydrated = new Set<string>();
    let progress = true;
    while (remaining.size > 0 && progress) {
      progress = false;
      for (const [id, member] of Array.from(remaining)) {
        const pending = Array.from(collectNestedWorkflowIds(member.normalized.graph)).filter(
          dependency => dependency !== id && bundleIds.has(dependency) && !hydrated.has(dependency),
        );
        if (pending.length > 0) continue;
        remaining.delete(id);
        hydrated.add(id);
        ordered.push(member);
        progress = true;
      }
    }
    if (remaining.size > 0) {
      throw new Error(
        `Dynamic workflow bundle has a circular nested-workflow dependency among: ${Array.from(remaining.keys())
          .sort()
          .join(', ')}.`,
      );
    }

    // Snapshot the registry slots this bundle will overwrite so a failure
    // anywhere below leaves the instance exactly as it was found.
    const registry = this.#workflows as Record<string, AnyWorkflow>;
    const priorWorkflows = new Map<string, AnyWorkflow | undefined>();
    const priorHiddenKeys = new Set<string>();
    for (const { normalized } of ordered) {
      priorWorkflows.set(normalized.id, registry[normalized.id]);
      if (this.#hiddenWorkflowKeys.has(normalized.id)) priorHiddenKeys.add(normalized.id);
    }
    const restoreRegistry = () => {
      for (const [id, prior] of priorWorkflows) {
        if (prior) registry[id] = prior;
        else delete registry[id];
        if (priorHiddenKeys.has(id)) this.#hiddenWorkflowKeys.add(id);
      }
    };

    try {
      for (const { normalized } of ordered) {
        const { workflow } = await rehydrateWorkflow(normalized, this);
        this.#replaceDynamicWorkflow(workflow as AnyWorkflow, normalized.id);
      }

      const store = await this.#storage?.getStore('workflowDefinitions');
      if (store) {
        for (const { normalized } of ordered) {
          await store.upsert({
            id: normalized.id,
            description: normalized.description,
            metadata: normalized.metadata,
            inputSchema: normalized.inputSchema,
            outputSchema: normalized.outputSchema,
            stateSchema: normalized.stateSchema,
            requestContextSchema: normalized.requestContextSchema,
            graph: normalized.graph,
            schedule: normalized.schedule,
          });
        }
      }
    } catch (error) {
      restoreRegistry();
      throw error;
    }

    // Synchronize declarative schedules only after every registry replacement
    // and definition upsert has succeeded. Run for every replacement — a
    // replacement that dropped its schedules must still sweep the old wf_*
    // rows. A sync failure is logged, not thrown: the registry and persisted
    // definitions are already consistent, and the next boot re-syncs.
    const worker = this.#findSchedulerWorker();
    if (worker?.scheduler) {
      try {
        const schedulesStore = await this.#storage?.getStore('schedules');
        if (schedulesStore) {
          await this.registerDeclarativeSchedules(schedulesStore);
        }
      } catch (error) {
        this.#logger?.error('Failed to synchronize declarative schedules after dynamic workflow registration', {
          workflowIds: ordered.map(({ normalized }) => normalized.id),
          error,
        });
      }
    }
  }

  /**
   * Load any previously persisted workflow definitions from storage and
   * live-register each one. Called by `startWorkers()` after storage init.
   * Bad rows are logged and skipped — one corrupt definition shouldn't sink
   * the rest.
   * @internal
   */
  async #loadDynamicWorkflows(): Promise<void> {
    const store = await this.#storage?.getStore('workflowDefinitions');
    if (!store) return;

    const { definitions } = await store.list({ status: 'active' });
    this.#failedDynamicWorkflowIds.clear();

    // Code-registered workflows win; storage is additive.
    const pending = definitions.filter(d => !(this.#workflows as Record<string, AnyWorkflow>)[d.id]);

    const pendingIds = new Set(pending.map(d => d.id));
    const deps = new Map<string, Set<string>>();
    for (const def of pending) {
      const all = collectNestedWorkflowIds(def.graph);
      const pendingDeps = new Set<string>();
      for (const id of all) if (pendingIds.has(id) && id !== def.id) pendingDeps.add(id);
      deps.set(def.id, pendingDeps);
    }

    // Hydrate in dependency order; anything left after the loop is a cycle.
    const remaining = new Map(pending.map(d => [d.id, d] as const));
    const loaded = new Set<string>();
    let progress = true;
    while (remaining.size > 0 && progress) {
      progress = false;
      for (const [id, def] of Array.from(remaining)) {
        const unresolved = Array.from(deps.get(id) ?? []).filter(d => !loaded.has(d));
        if (unresolved.length > 0) continue;
        remaining.delete(id);
        progress = true;
        try {
          const { workflow } = await rehydrateWorkflow(
            {
              id: def.id,
              description: def.description,
              metadata: def.metadata,
              inputSchema: def.inputSchema as Record<string, any>,
              outputSchema: def.outputSchema as Record<string, any>,
              stateSchema: def.stateSchema as Record<string, any> | undefined,
              requestContextSchema: def.requestContextSchema as Record<string, any> | undefined,
              graph: def.graph,
              schedule: def.schedule,
            },
            this,
            // Lenient at boot (save path is strict): degrade to z.any() + warn.
            {
              onUnsupportedSchema: 'warn',
              onUnsupported: message => this.#logger?.warn?.(`Dynamic workflow "${def.id}": ${message}`),
            },
          );
          this.addWorkflow(workflow as AnyWorkflow, def.id);
          loaded.add(def.id);
        } catch (error) {
          this.#failedDynamicWorkflowIds.add(def.id);
          this.#logger?.error?.(`Failed to load dynamic workflow "${def.id}"`, { error });
        }
      }
    }
    if (remaining.size > 0) {
      for (const id of remaining.keys()) this.#failedDynamicWorkflowIds.add(id);
      const stuck = Array.from(remaining.keys()).join(', ');
      this.#logger?.error?.(
        `Failed to load dynamic workflows (cycle or unresolved nested-workflow reference): ${stuck}`,
      );
    }
  }

  /**
   * Signal that a schedule has been registered imperatively at runtime
   * (e.g. `mastra.schedules.create()` after `startWorkers()`). Flips the
   * scheduler-requested flag and, if workers are already running,
   * lazily injects + starts both the scheduler and agent-schedule workers.
   *
   * @internal
   */
  async __ensureScheduleRuntimeReady(): Promise<void> {
    this.#schedulerRequested = true;
    if (this.#workersStarted) {
      await this.#ensureSchedulingWorkersStarted();
    }
  }

  /**
   * Publish a best-effort cross-process wake after the schedule row is durable.
   * This also runs in producer-only (`workers: false`) processes.
   *
   * @internal
   */
  async __publishSchedulerWake(scheduleId: string): Promise<void> {
    try {
      await this.#pubsub.publish(SCHEDULER_WAKE_TOPIC, { type: SCHEDULER_WAKE_EVENT, runId: scheduleId, data: {} });
    } catch (err) {
      this.#logger?.warn?.('Failed to publish scheduler wake event', err as any);
    }
  }

  /** Subscribe for cross-process scheduler wakes. Idempotent. */
  async #wireSchedulerWakeSubscription(): Promise<void> {
    if (this.#schedulerWakeSubscription) return;
    const cb: EventCallback = async (event, ack, nack) => {
      try {
        // Persistent backends require every delivery, including unknown event
        // types, to be settled.
        if (event.type !== SCHEDULER_WAKE_EVENT) {
          await ack?.();
          return;
        }
        this.#schedulerRequested = true;
        // Mid-boot (subscribed before the worker start loop ran) the flag is
        // enough: `startWorkers()` re-checks it before returning. Injecting
        // here would race that loop and start the scheduler twice.
        if (this.#workersStarted) {
          await this.#ensureSchedulingWorkersStarted();
          // A running scheduler sleeps until its earliest fire; the new or
          // changed schedule may be due sooner.
          this.#findSchedulerWorker()?.scheduler?.wake();
        }
        await ack?.();
      } catch (err) {
        await nack?.();
        // Some PubSub backends invoke callbacks without observing returned
        // promise rejections, so log after nacking instead of rethrowing.
        this.#logger?.warn?.('Failed to start scheduling workers from wake event', err as any);
      }
    };
    this.#schedulerWakeSubscription = cb;
    try {
      // Wake events are transient hints; the awaited boot probe below is the
      // durable recovery path. Starting from latest avoids replaying retained
      // wakes and starting the scheduler when no schedule rows remain. The
      // subscription stays wired while the scheduler runs, to re-arm it.
      await this.#pubsub.subscribe(SCHEDULER_WAKE_TOPIC, cb, { startFrom: 'latest' });
    } catch (err) {
      // Allow a later startWorkers() call to retry a transient subscribe error.
      if (this.#schedulerWakeSubscription === cb) {
        this.#schedulerWakeSubscription = undefined;
      }
      throw err;
    }
  }

  async #unwireSchedulerWakeSubscription(): Promise<void> {
    const cb = this.#schedulerWakeSubscription;
    if (!cb) return;
    this.#schedulerWakeSubscription = undefined;
    await this.#pubsub.unsubscribe(SCHEDULER_WAKE_TOPIC, cb);
  }

  /**
   * One-shot boot probe for persisted agent, workflow, or notification-dispatch
   * schedules. Runtime discovery uses the wake subscription instead.
   */
  async #detectPersistedSchedulerWork(): Promise<void> {
    if (!this.#storage) return;
    try {
      const schedulesStore = await this.#storage.getStore('schedules');
      if (!schedulesStore) return;

      const rows = await schedulesStore.listSchedules();
      let hasWork = rows.some(row => row.id !== NOTIFICATION_DISPATCH_SCHEDULE_ROW_ID);
      // A leftover dispatcher row is only work while deferred notifications
      // are pending. Otherwise its once-a-minute cron would keep the scheduler
      // polling storage forever, and nothing would consume it when dispatch
      // has since been disabled.
      const dispatchEnabled = this.#notificationDispatchConfig?.enabled !== false;
      if (!hasWork && dispatchEnabled && rows.some(row => row.id === NOTIFICATION_DISPATCH_SCHEDULE_ROW_ID)) {
        const notifications = await this.#storage.getStore('notifications');
        hasWork = notifications ? await hasPendingDeferredNotifications(notifications) : false;
      }
      if (hasWork) this.#schedulerRequested = true;
    } catch (err) {
      this.#logger?.warn?.('Failed to detect persisted scheduler work on boot', err as any);
    }
  }

  /**
   * Signal that a deferred notification exists and the dispatcher schedule is
   * needed. Lazily upserts the dispatcher schedule row (imperative, non-`wf_`
   * id so declarative orphan-cleanup leaves it alone) and requests the
   * scheduler — mirroring `__ensureScheduleRuntimeReady()`. This also supports
   * processes that publish notifications without running workers locally.
   *
   * The row is read on every call rather than memoized: the dispatcher deletes
   * it once nothing is pending (`__releaseNotificationDispatchIfIdle()`),
   * possibly from another process, and the next deferral must re-arm it.
   *
   * @internal
   */
  async __ensureNotificationDispatchReady(): Promise<void> {
    if (this.#notificationDispatchConfig?.enabled === false) return;
    if (!this.#storage) return;

    let created = false;
    try {
      const schedulesStore = await this.#storage.getStore('schedules');
      if (!schedulesStore) return;

      const desired = buildNotificationDispatchSchedule(this.#notificationDispatchConfig);
      const existing = await schedulesStore.getSchedule(NOTIFICATION_DISPATCH_SCHEDULE_ROW_ID);
      if (!existing) {
        try {
          await schedulesStore.createSchedule(desired);
          created = true;
        } catch (err) {
          // Another instance may have created the row concurrently — only
          // rethrow if it's still missing.
          const raced = await schedulesStore.getSchedule(NOTIFICATION_DISPATCH_SCHEDULE_ROW_ID);
          if (!raced) throw err;
        }
      } else {
        // Patch the row if the dispatch config changed across deploys.
        const patch: ScheduleUpdate = {};
        if (existing.cron !== desired.cron) {
          patch.cron = desired.cron;
          patch.nextFireAt = desired.nextFireAt;
        }
        if (!targetsEqual(existing.target, desired.target)) patch.target = desired.target;
        if (Object.keys(patch).length > 0) {
          await schedulesStore.updateSchedule(NOTIFICATION_DISPATCH_SCHEDULE_ROW_ID, patch);
        }
      }
    } catch (err) {
      // The next deferred notification retries the upsert.
      this.#logger?.warn?.('Failed to ensure notification dispatch schedule', err as any);
      return;
    }

    // Request the scheduler once per process, and wake schedulers everywhere
    // whenever the row is (re)created.
    if (this.#notificationDispatchReady && !created) return;
    this.#notificationDispatchReady = true;
    this.#schedulerRequested = true;
    if (this.#workersStarted) {
      await this.#ensureSchedulingWorkersStarted();
    }
    await this.__publishSchedulerWake(NOTIFICATION_DISPATCH_SCHEDULE_ROW_ID);
  }

  /**
   * Called by the dispatcher after each pass. When no deferred notification is
   * pending, deletes the dispatcher schedule row so its cron stops firing and
   * an idle app stops polling storage. The next deferral re-creates it.
   *
   * @internal
   */
  async __releaseNotificationDispatchIfIdle(): Promise<void> {
    if (!this.#storage) return;
    try {
      const [schedulesStore, notifications] = await Promise.all([
        this.#storage.getStore('schedules'),
        this.#storage.getStore('notifications'),
      ]);
      if (!schedulesStore || !notifications) return;
      if (await hasPendingDeferredNotifications(notifications)) return;

      await schedulesStore.deleteSchedule(NOTIFICATION_DISPATCH_SCHEDULE_ROW_ID);
      this.#notificationDispatchReady = false;

      // A deferral elsewhere may have written its record and seen the row
      // just before the delete. It won't re-create the row, so re-check after
      // deleting and re-arm on its behalf.
      if (await hasPendingDeferredNotifications(notifications)) {
        await this.__ensureNotificationDispatchReady();
      }
    } catch (err) {
      // Leaving the row in place only costs extra dispatch passes.
      this.#logger?.warn?.('Failed to release idle notification dispatch schedule', err as any);
    }
  }

  /**
   * Lazily inject and start the SchedulerWorker (and AgentScheduleWorker when
   * needed) after `startWorkers()` has already run. Used by features that
   * surface a need for the scheduler at runtime (e.g.
   * `mastra.schedules.create()`). No-op when the scheduler is disabled, no
   * storage is configured, or the workers are already present.
   *
   * @internal
   */
  async #ensureSchedulingWorkersStarted(): Promise<void> {
    // Memoize the in-flight startup so concurrent callers can't both pass the
    // worker-existence checks and start duplicate workers (which would
    // double-subscribe to the scheduling topics on push-based pubsubs).
    if (!this.#schedulingWorkersStartPromise) {
      this.#schedulingWorkersStartPromise = this.#startSchedulingWorkers().finally(() => {
        this.#schedulingWorkersStartPromise = undefined;
      });
    }
    await this.#schedulingWorkersStartPromise;
  }

  async #startSchedulingWorkers(): Promise<void> {
    if (this.#workerFilter && !this.#workerFilter.has('scheduler')) return;
    if (!this.#shouldEnableScheduler()) return;
    if (!this.#storage) return;

    const deps: WorkerDeps = {
      pubsub: this.#pubsub,
      storage: this.#storage,
      logger: this.#logger as unknown as IMastraLogger,
      mastra: this,
    };

    // Subscribe the agent-schedule consumer before the scheduler's eager first
    // tick, which would otherwise publish fires nobody receives (#32666).
    const agentScheduleSelected = !this.#workerFilter || this.#workerFilter.has('agent-schedule');
    if (agentScheduleSelected) {
      let agentScheduleWorker = this.#findAgentScheduleWorker();
      if (!agentScheduleWorker) {
        const { AgentScheduleWorker } = await import('../schedules/worker');
        agentScheduleWorker = new AgentScheduleWorker();
        agentScheduleWorker.__registerMastra(this);
        this.#workers.push(agentScheduleWorker);
      }
      if (!agentScheduleWorker.isRunning) {
        await agentScheduleWorker.init(deps);
        await agentScheduleWorker.start();
      }
    }

    let schedulerWorker = this.#findSchedulerWorker();
    if (!schedulerWorker) {
      schedulerWorker = new SchedulerWorker(this.#schedulerConfig);
      schedulerWorker.__registerMastra(this);
      this.#workers.push(schedulerWorker);
    }
    if (!schedulerWorker.isRunning) {
      await schedulerWorker.init(deps);
      await schedulerWorker.start();
    }
  }

  private registerStaticWorkflowScorers(workflow: AnyWorkflow): void {
    for (const step of Object.values(workflow.steps ?? {})) {
      const scorers = step.scorers;
      if (!scorers || typeof scorers === 'function') {
        continue;
      }

      for (const [, entry] of Object.entries(scorers)) {
        this.addScorer(entry.scorer, undefined, { source: 'code' });
      }
    }
  }

  /**
   * Sets the storage provider for the Mastra instance.
   *
   * @example
   * ```typescript
   * const mastra = new Mastra();
   *
   * // Set PostgreSQL storage
   * mastra.setStorage(new PostgresStore({
   *   connectionString: process.env.DATABASE_URL
   * }));
   *
   * // Now agents can use memory with the storage
   * const agent = new Agent({
   *   id: 'assistant',
   *   name: 'assistant',
   *   memory: new Memory({ storage: mastra.getStorage() })
   * });
   * ```
   */
  public setStorage(storage: MastraCompositeStore) {
    const knowledgeInstances = Object.values(this.#knowledge);
    if (
      knowledgeInstances.some(instance => !instance.hasOwnStorage) &&
      knowledgeInstances.some(instance => instance.hasOwnStorage && instance.__usesStorage(storage))
    ) {
      throw new MastraError({
        id: 'MASTRA_SET_STORAGE_KNOWLEDGE_CONFLICT',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: 'Cannot set Mastra storage because a named Knowledge instance already uses that backend.',
        details: { status: 409 },
      });
    }

    this.#storageFallbackWarningPending = false;
    this.#storageSource = getStorageSource(storage);
    this.#storage = augmentWithInit(storage);
    this.#storage?.__registerMastra?.(this as unknown as Parameters<NonNullable<typeof storage.__registerMastra>>[0]);
    // Storage attached after construction must log through this instance's logger too.
    this.#storage.__setLogger(this.#logger);
    for (const knowledge of Object.values(this.#knowledge)) {
      if (!knowledge.hasOwnStorage) {
        knowledge.setStorage(this.#storage, this.#storageSource);
      }
    }
    this.#ensureBackgroundTaskManager();
    // If storage was attached after construction, the SchedulerWorker
    // will pick it up when startWorkers() is called.
  }

  /**
   * Wire a logger into observability. Adaptable loggers get trace
   * correlation + export attached in place (native record path); other
   * loggers are wrapped in the deprecated DualLogger fallback.
   */
  #wireLoggerObservability(logger: TLogger): TLogger {
    const inner = logger as unknown as IMastraLogger;

    if (isAdaptableLogger(inner)) {
      // Idempotent: the constructor and setLogger() may both wire the same
      // logger instance — attach only once.
      if (this.#wiredLoggers.has(inner)) return logger;
      this.#wiredLoggers.add(inner);
      // __attachObservability mutates the logger instance: sharing one logger
      // across Mastra instances means the last attach wins — earlier
      // instances' logs export to the newest Mastra's observability (and the
      // logger holds a strong reference to it). Surface this instead of
      // silently clobbering.
      const ownershipKey = inner.__observabilityAttachmentKey?.() ?? inner;
      const previousOwner = attachedLoggerOwners.get(ownershipKey);
      // Only warn when export is active: re-attaching clobbers the export
      // target only when loggerOptions.export is enabled. With export disabled
      // there is nothing to clobber, so the warning would be a false positive.
      if (previousOwner && previousOwner !== this && this.#loggerAdapterOptions.export) {
        try {
          inner.warn(
            'This logger instance is already wired to another Mastra instance; re-attaching. ' +
              'Its observability export now targets the newest Mastra. ' +
              'Create a separate logger per Mastra instance to keep exports isolated.',
          );
        } catch {
          // A throwing logger must not break Mastra construction.
        }
      }
      attachedLoggerOwners.set(ownershipKey, this);
      inner.__attachObservability({
        resolveTraceFields,
        getLogSink: () => {
          if (!this.#loggerAdapterOptions.export || isObservabilityExportSuppressed()) return undefined;
          // Prefer the span-correlated logger context; fall back to the
          // global one so non-span logs are still exported (uncorrelated).
          const span = resolveCurrentSpan();
          const correlated = span?.observabilityInstance?.getLoggerContext?.(span);
          // Resolve the real logger context directly (not `loggerVNext`,
          // which falls back to a truthy no-op) so adapters skip record
          // derivation entirely when observability is not configured.
          return correlated ?? this.#observability.getDefaultInstance()?.getLoggerContext?.();
        },
        options: this.#loggerAdapterOptions,
      });
      return logger;
    }

    // Already wrapped (e.g. setLogger() re-invoked with the wired logger, or
    // another Mastra instance's wrapper passed in). Rewire the underlying
    // logger for this instance so exports target this instance's
    // observability; for our own wrapper this is idempotent via
    // #fallbackWrappers.
    if (inner instanceof DualLogger) {
      return this.#wireLoggerObservability(inner.baseLogger as unknown as TLogger);
    }

    // Idempotent: the constructor wires the logger and then setLogger() is
    // called with the same unwrapped instance — reuse the existing wrapper
    // so the deprecation notice fires only once per logger instance.
    const existing = this.#fallbackWrappers.get(inner);
    if (existing) return existing as unknown as TLogger;

    // Deprecated fallback: dual-write wrapper. Native records (stdout) do
    // not receive trace correlation on this path.
    try {
      inner.debug?.(
        'Configured logger does not support observability adapters; falling back to DualLogger (deprecated). ' +
          'Implement __attachObservability() on your logger to get trace-correlated stdout.',
      );
    } catch {
      // A throwing logger must not break Mastra construction.
    }
    // Resolve the real logger context directly (not `loggerVNext`, which
    // falls back to a truthy no-op) so the fallback skips record derivation
    // entirely when observability is not configured.
    const wrapper = new DualLogger(
      inner,
      this.#loggerAdapterOptions.export
        ? () => this.#observability.getDefaultInstance()?.getLoggerContext?.()
        : undefined,
    );
    this.#fallbackWrappers.set(inner, wrapper);
    return wrapper as unknown as TLogger;
  }

  public setLogger({ logger }: { logger: TLogger }) {
    this.#logger = this.#wireLoggerObservability(logger);

    if (this.#agents) {
      Object.keys(this.#agents).forEach(key => {
        this.#agents?.[key]?.__setLogger(this.#logger);
        this.#agents?.[key]?.getChannels()?.__setLogger(this.#logger);
      });
    }

    Object.values(this.#harnesses ?? {}).forEach(controller => controller.getChannels()?.__setLogger(this.#logger));

    if (this.#deployer) {
      this.#deployer.__setLogger(this.#logger);
    }

    if (this.#tts) {
      Object.keys(this.#tts).forEach(key => {
        this.#tts?.[key]?.__setLogger(this.#logger);
      });
    }

    if (this.#storage) {
      this.#storage.__setLogger(this.#logger);
    }

    if (this.#vectors) {
      Object.keys(this.#vectors).forEach(key => {
        this.#vectors?.[key]?.__setLogger(this.#logger);
      });
    }

    if (this.#mcpServers) {
      Object.keys(this.#mcpServers).forEach(key => {
        this.#mcpServers?.[key]?.__setLogger(this.#logger);
      });
    }

    if (this.#workflows) {
      Object.keys(this.#workflows).forEach(key => {
        this.#workflows?.[key]?.__setLogger(this.#logger);
      });
    }

    Object.values(this.#knowledge).forEach(knowledge => knowledge.__setLogger(this.#logger));

    if (this.#serverAdapter) {
      this.#serverAdapter.__setLogger(this.#logger);
    }

    if (this.#workspace) {
      this.#workspace.__setLogger(this.#logger);
    }

    if (this.#memory) {
      Object.keys(this.#memory).forEach(key => {
        this.#memory?.[key]?.__setLogger(this.#logger);
      });
    }

    // Pass an export-suppressed view of the logger to observability so its
    // internal logs never feed back into observability export.
    this.#observability.setLogger({ logger: this.#observabilitySafeLogger() as unknown as TLogger });
  }

  /**
   * A view of the current logger safe to hand to observability internals:
   * unwraps the DualLogger fallback and suppresses observability export.
   */
  #observabilitySafeLogger(): IMastraLogger {
    const inner =
      this.#logger instanceof DualLogger ? this.#logger.baseLogger : (this.#logger as unknown as IMastraLogger);
    return createExportSuppressedLogger(inner);
  }

  /**
   * Gets all registered text-to-speech (TTS) providers.
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   tts: {
   *     openai: new OpenAITTS({
   *       apiKey: process.env.OPENAI_API_KEY,
   *       voice: 'alloy'
   *     })
   *   }
   * });
   *
   * const ttsProviders = mastra.getTTS();
   * const openaiTTS = ttsProviders?.openai;
   * if (openaiTTS) {
   *   const audioBuffer = await openaiTTS.synthesize('Hello, world!');
   * }
   * ```
   */
  public getTTS() {
    return this.#tts;
  }

  /**
   * Gets the currently configured logger instance.
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   logger: new PinoLogger({
   *     name: 'MyApp',
   *     level: 'info'
   *   })
   * });
   *
   * const logger = mastra.getLogger();
   * logger.info('Application started');
   * logger.error('An error occurred', { error: 'details' });
   * ```
   */
  public getLogger() {
    return this.#logger;
  }

  /**
   * Gets the currently configured storage provider.
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   storage: new LibSQLStore({ id: 'mastra-storage', url: 'file:./data.db' })
   * });
   *
   * // Use the storage in agent memory
   * const agent = new Agent({
   *   id: 'assistant',
   *   name: 'assistant',
   *   memory: new Memory({
   *     storage: mastra.getStorage()
   *   })
   * });
   * ```
   */
  public getStorage() {
    return this.#storage;
  }

  get observability(): ObservabilityEntrypoint {
    return this.#observability;
  }

  /**
   * Structured logging API for observability.
   * Logs emitted via this API will not have trace correlation when used outside a span.
   * Use for startup logs, background jobs, or other non-traced scenarios.
   *
   * Note: For the infrastructure logger (IMastraLogger), use getLogger() instead.
   */
  get loggerVNext(): LoggerContext {
    return this.#observability.getDefaultInstance()?.getLoggerContext?.() ?? noOpLoggerContext;
  }

  /**
   * Direct metrics API for use outside trace context.
   * Metrics emitted via this API will not have auto correlation or cost context from spans.
   * Use for background jobs, startup metrics, or other non-traced scenarios.
   */
  get metrics(): MetricsContext {
    return this.#observability.getDefaultInstance()?.getMetricsContext?.() ?? noOpMetricsContext;
  }

  public getServerMiddleware() {
    return this.#serverMiddleware;
  }

  public getServerCache() {
    return this.#serverCache;
  }

  public setServerMiddleware(serverMiddleware: Middleware | Middleware[]) {
    if (typeof serverMiddleware === 'function') {
      this.#serverMiddleware = [
        {
          handler: serverMiddleware,
          path: '/api/*',
        },
      ];
      return;
    }

    if (!Array.isArray(serverMiddleware)) {
      const error = new MastraError({
        id: 'MASTRA_SET_SERVER_MIDDLEWARE_INVALID_TYPE',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: `Invalid middleware: expected a function or array, received ${typeof serverMiddleware}`,
      });
      this.#logger?.trackException(error);
      throw error;
    }

    this.#serverMiddleware = serverMiddleware.map(m => {
      if (typeof m === 'function') {
        return {
          handler: m,
          path: '/api/*',
        };
      }
      return {
        handler: m.handler,
        path: m.path || '/api/*',
        runOnPublicRoutes: m.runOnPublicRoutes,
      };
    });
  }

  public getServer() {
    return this.#server;
  }

  /**
   * Gets the Studio-specific authentication and authorization configuration.
   *
   * @returns The studio config, or undefined if not configured
   *
   * @example
   * ```typescript
   * const studioConfig = mastra.getStudio();
   * if (studioConfig?.auth) {
   *   // Studio has separate auth configured
   * }
   * ```
   */
  public getStudio() {
    return this.#studio;
  }

  /**
   * Sets the server adapter for this Mastra instance.
   *
   * The server adapter provides access to the underlying server app (e.g., Hono, Express)
   * and allows users to call routes directly via `app.fetch()` instead of making HTTP requests.
   *
   * This is typically called by `createHonoServer` or similar factory functions during
   * server initialization.
   *
   * @param adapter - The server adapter instance (e.g., MastraServer from @mastra/hono or @mastra/express)
   *
   * @example
   * ```typescript
   * const app = new Hono();
   * const adapter = new MastraServer({ app, mastra });
   * mastra.setMastraServer(adapter);
   * ```
   */
  public setMastraServer(adapter: MastraServerBase): void {
    if (this.#serverAdapter) {
      this.#logger?.debug(
        'Replacing existing server adapter. Only one adapter should be registered per Mastra instance.',
      );
    }
    this.#serverAdapter = adapter;
    // Inject the logger into the adapter
    if (this.#logger) {
      adapter.__setLogger(this.#logger);
    }
  }

  /**
   * Gets the server adapter for this Mastra instance.
   *
   * @returns The server adapter, or undefined if not set
   *
   * @example
   * ```typescript
   * const adapter = mastra.getMastraServer();
   * if (adapter) {
   *   const app = adapter.getApp<Hono>();
   * }
   * ```
   */
  public getMastraServer(): MastraServerBase | undefined {
    return this.#serverAdapter;
  }

  /**
   * Gets the server app from the server adapter.
   *
   * This is a convenience method that calls `getMastraServer()?.getApp<T>()`.
   * Use this to access the underlying server framework's app instance (e.g., Hono, Express)
   * for direct operations like calling routes via `app.fetch()`.
   *
   * @template T - The expected type of the app (e.g., Hono, Express Application)
   * @returns The server app, or undefined if no adapter is set
   *
   * @example
   * ```typescript
   * // After createHonoServer() is called:
   * const app = mastra.getServerApp<Hono>();
   *
   * // Call routes directly without HTTP overhead
   * const response = await app?.fetch(new Request('http://localhost/health'));
   * const data = await response?.json();
   * ```
   */
  public getServerApp<T = unknown>(): T | undefined {
    return this.#serverAdapter?.getApp<T>();
  }

  public getBundlerConfig() {
    return this.#bundler;
  }

  public async listLogsByRunId({
    runId,
    transportId,
    fromDate,
    toDate,
    logLevel,
    filters,
    page,
    perPage,
  }: {
    runId: string;
    transportId: string;
    fromDate?: Date;
    toDate?: Date;
    logLevel?: LogLevel;
    filters?: Record<string, any>;
    page?: number;
    perPage?: number;
  }) {
    if (!transportId) {
      const error = new MastraError({
        id: 'MASTRA_LIST_LOGS_BY_RUN_ID_MISSING_TRANSPORT',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: 'Transport ID is required',
        details: {
          runId,
          transportId,
        },
      });
      this.#logger?.trackException(error);
      throw error;
    }

    if (!this.#logger?.listLogsByRunId) {
      const error = new MastraError({
        id: 'MASTRA_GET_LOGS_BY_RUN_ID_LOGGER_NOT_CONFIGURED',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.SYSTEM,
        text: 'Logger is not configured or does not support listLogsByRunId operation',
        details: {
          runId,
          transportId,
        },
      });
      this.#logger?.trackException(error);
      throw error;
    }

    return await this.#logger.listLogsByRunId({
      runId,
      transportId,
      fromDate,
      toDate,
      logLevel,
      filters,
      page,
      perPage,
    });
  }

  public async listLogs(
    transportId: string,
    params?: {
      fromDate?: Date;
      toDate?: Date;
      logLevel?: LogLevel;
      filters?: Record<string, any>;
      page?: number;
      perPage?: number;
    },
  ) {
    if (!transportId) {
      const error = new MastraError({
        id: 'MASTRA_GET_LOGS_MISSING_TRANSPORT',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: 'Transport ID is required',
        details: {
          transportId,
        },
      });
      this.#logger?.trackException(error);
      throw error;
    }

    if (!this.#logger) {
      const error = new MastraError({
        id: 'MASTRA_GET_LOGS_LOGGER_NOT_CONFIGURED',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.SYSTEM,
        text: 'Logger is not set',
        details: {
          transportId,
        },
      });
      throw error;
    }

    return await this.#logger.listLogs(transportId, params);
  }

  /**
   * Gets all registered Model Context Protocol (MCP) server instances.
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   mcpServers: {
   *     filesystem: new FileSystemMCPServer({
   *       rootPath: '/app/data'
   *     })
   *   }
   * });
   *
   * const mcpServers = mastra.getMCPServers();
   * if (mcpServers) {
   *   const fsServer = mcpServers.filesystem;
   *   const tools = await fsServer.listTools();
   * }
   * ```
   */
  public listMCPServers(): Record<string, MCPServerBase> | undefined {
    return this.#mcpServers;
  }

  /**
   * Adds a new MCP server to the Mastra instance.
   *
   * This method allows dynamic registration of MCP servers after the Mastra instance
   * has been created. The server will be initialized with ID, Mastra instance, and logger.
   *
   * @throws {MastraError} When an MCP server with the same key already exists
   *
   * @example
   * ```typescript
   * const mastra = new Mastra();
   * const newServer = new FileSystemMCPServer({
   *   rootPath: '/data'
   * });
   * mastra.addMCPServer(newServer); // Uses server.id as key
   * // or
   * mastra.addMCPServer(newServer, 'customKey'); // Uses custom key
   * ```
   */
  public addMCPServer<M extends MCPServerBase>(server: M, key?: string): void {
    if (!server) {
      throw createUndefinedPrimitiveError('mcp-server', server, key);
    }
    // If a key is provided, try to set it as the ID
    // The setId method will only update if the ID wasn't explicitly set by the user
    if (key) {
      server.setId(key);
    }

    // Now resolve the ID after potentially setting it
    const resolvedId = server.id;
    if (!resolvedId) {
      const error = new MastraError({
        id: 'MASTRA_ADD_MCP_SERVER_MISSING_ID',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: 'MCP server must expose an id or be registered under one',
        details: { status: 400 },
      });
      this.#logger?.trackException(error);
      throw error;
    }

    const serverKey = key ?? resolvedId;
    const servers = this.#mcpServers as Record<string, MCPServerBase>;
    if (servers[serverKey]) {
      return;
    }

    // Initialize the server
    server.__registerMastra(this);
    server.__setLogger(this.getLogger());
    servers[serverKey] = server;
  }

  /**
   * Retrieves a specific MCP server instance by registration key.
   *
   * @throws {MastraError} When the specified MCP server is not found
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   mcpServers: {
   *     filesystem: new FileSystemMCPServer({...})
   *   }
   * });
   *
   * const fsServer = mastra.getMCPServer('filesystem');
   * const tools = await fsServer.listTools();
   * ```
   */
  public getMCPServer<TMCPServerName extends keyof TMCPServers>(
    name: TMCPServerName,
  ): TMCPServers[TMCPServerName] | undefined {
    if (!this.#mcpServers || !this.#mcpServers[name]) {
      this.#logger?.debug(`MCP server with name ${String(name)} not found`);
      return undefined as TMCPServers[TMCPServerName] | undefined;
    }
    return this.#mcpServers[name];
  }

  /**
   * Retrieves a specific Model Context Protocol (MCP) server instance by its logical ID.
   *
   * This method searches for an MCP server using its logical ID. If a version is specified,
   * it returns the exact version match. If no version is provided, it returns the server
   * with the most recent release date.
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   mcpServers: {
   *     filesystem: new FileSystemMCPServer({
   *       id: 'fs-server',
   *       version: '1.0.0',
   *       rootPath: '/app/data'
   *     })
   *   }
   * });
   *
   * const fsServer = mastra.getMCPServerById('fs-server');
   * if (fsServer) {
   *   const tools = await fsServer.listTools();
   * }
   * ```
   */
  public getMCPServerById<TMCPServerName extends keyof TMCPServers>(
    serverId: TMCPServers[TMCPServerName]['id'],
    version?: string,
  ): TMCPServers[TMCPServerName] | undefined {
    if (!this.#mcpServers) {
      return undefined;
    }

    const allRegisteredServers = Object.values(this.#mcpServers || {});

    const matchingLogicalIdServers = allRegisteredServers.filter(server => server.id === serverId);

    if (matchingLogicalIdServers.length === 0) {
      this.#logger?.debug(`No MCP servers found with logical ID: ${serverId}`);
      return undefined;
    }

    if (version) {
      const specificVersionServer = matchingLogicalIdServers.find(server => server.version === version);
      if (!specificVersionServer) {
        this.#logger?.debug(`MCP server with logical ID '${serverId}' found, but not version '${version}'.`);
      }
      return specificVersionServer as TMCPServers[TMCPServerName] | undefined;
    }
    // No version specified, find the one with the most recent releaseDate
    if (matchingLogicalIdServers.length === 1) {
      return matchingLogicalIdServers[0] as TMCPServers[TMCPServerName];
    }

    matchingLogicalIdServers.sort((a, b) => {
      // Ensure releaseDate exists and is a string before creating a Date object
      const dateAVal = a.releaseDate && typeof a.releaseDate === 'string' ? new Date(a.releaseDate).getTime() : NaN;
      const dateBVal = b.releaseDate && typeof b.releaseDate === 'string' ? new Date(b.releaseDate).getTime() : NaN;

      if (isNaN(dateAVal) && isNaN(dateBVal)) return 0;
      if (isNaN(dateAVal)) return 1; // Treat invalid/missing dates as older
      if (isNaN(dateBVal)) return -1; // Treat invalid/missing dates as older

      return dateBVal - dateAVal; // Sorts in descending order of time (latest first)
    });

    // After sorting, the first element should be the latest if its date is valid
    if (matchingLogicalIdServers.length > 0) {
      const latestServer = matchingLogicalIdServers[0];
      if (
        latestServer &&
        latestServer.releaseDate &&
        typeof latestServer.releaseDate === 'string' &&
        !isNaN(new Date(latestServer.releaseDate).getTime())
      ) {
        return latestServer as TMCPServers[TMCPServerName];
      }
    }
    this.#logger?.warn(
      `Could not determine the latest server for logical ID '${serverId}' due to invalid or missing release dates, or no servers left after filtering.`,
    );
    return undefined;
  }

  /**
   * Wrap a user-provided topic listener so the delivery is acknowledged once
   * the listener resolves. User listeners take only the event, so nothing
   * would ever call `ack` for them — and on a durable transport (Redis
   * consumer groups) an unacknowledged delivery stays pending for the life of
   * the subscription. A throwing listener nacks instead so the transport can
   * redeliver rather than assume success.
   *
   * The wrapper is memoized per listener so `removeTopicListener` can
   * unsubscribe the exact callback `addTopicListener` registered.
   */
  #ackingTopicListeners = new WeakMap<(event: any) => Promise<void> | void, EventCallback>();

  #ackingTopicListener(listener: (event: any) => Promise<void> | void): EventCallback {
    const existing = this.#ackingTopicListeners.get(listener);
    if (existing) return existing;
    const wrapped: EventCallback = async (event, ack, nack) => {
      try {
        await listener(event);
      } catch (err) {
        this.#logger?.error?.('Error in topic listener; nacking event', {
          eventType: event.type,
          err: err instanceof Error ? err.message : err,
        });
        await nack?.();
        return;
      }
      await ack?.();
    };
    this.#ackingTopicListeners.set(listener, wrapped);
    return wrapped;
  }

  public async addTopicListener(topic: string, listener: (event: any) => Promise<void>) {
    await this.#pubsub.subscribe(topic, this.#ackingTopicListener(listener));
  }

  public async removeTopicListener(topic: string, listener: (event: any) => Promise<void>) {
    await this.#pubsub.unsubscribe(topic, this.#ackingTopicListener(listener));
  }

  /**
   * @internal Registers what a workflow event may need on this instance: the durable loop
   * workflow of every agent added so far, and the experiment workflow for experiment events.
   * Workers that process this instance's events with their own processor call it before each event;
   * it does the same setup handleWorkflowEvent does.
   */
  async __prepareWorkflowEvent(event: Event): Promise<void> {
    this.#initializeDurableAgents();
    // A process that never started the experiment (e.g. one handling a pushed
    // event per request) still has to resolve the experiment workflow.
    if (event.data?.workflowId === EXPERIMENT_WORKFLOW_ID) {
      await this.__ensureExperimentWorkflow();
    }
  }

  /** Build native durable agents' engines and register their workflows, so event ownership checks can find them. */
  #initializeDurableAgents(): void {
    for (const agent of Object.values(this.#agents ?? {})) {
      if (hasDurableExecution(agent) && !isDurableAgentLike(agent)) agent.__initializeDurableExecution();
    }
    this.#durableAgentsInitialized = true;
  }

  /**
   * Process a single workflow event. Shared entry point used by:
   * - pull-mode workers (OrchestrationWorker)
   * - in-process push pubsubs (EventEmitterPubSub) wired during startWorkers()
   * - HTTP push delivered to `POST /api/workers/events`
   *
   * Returns `{ ok: true }` on success; the caller should ack/return 2xx.
   * Returns `{ ok: false, retry: true }` on transient failure; the caller
   * should nack/return 5xx so the broker retries.
   */
  public async handleWorkflowEvent(event: Event): Promise<{ ok: true } | { ok: false; retry: boolean }> {
    try {
      this.#initializeDurableAgents();
    } catch (error) {
      this.#logger.error('Failed to initialize durable agents for workflow event', { error });
      return { ok: false, retry: true };
    }
    // A process that never started the experiment (e.g. one handling a pushed
    // event per request) still has to resolve the experiment workflow.
    if (event.data?.workflowId === EXPERIMENT_WORKFLOW_ID) {
      await this.__ensureExperimentWorkflow();
    }
    if (!this.#workflowEventProcessor) {
      this.#workflowEventProcessor = new WorkflowEventProcessor({ mastra: this });
    }
    return this.#workflowEventProcessor.handle(event);
  }

  /**
   * Registers how this instance's workers run a workflow event while they are
   * consuming. Returns a release that unregisters it unless it was replaced.
   *
   * @internal
   */
  public __registerWorkflowEventConsumer(consumer: (event: Event) => Promise<WorkflowEventResult>): () => void {
    this.#workflowEventConsumer = consumer;
    return () => {
      if (this.#workflowEventConsumer === consumer) this.#workflowEventConsumer = undefined;
    };
  }

  /** @internal */
  __publishLocalScheduledWorkflowStart(event: Omit<Event, 'id' | 'createdAt'>): Promise<void> {
    const localScheduleDispatchId = crypto.randomUUID();
    localScheduledStarts.set(localScheduleDispatchId, { claimant: this, deliveries: new Map() });
    return this.#pubsub.publish(
      'workflows',
      { ...event, data: { ...event.data, localScheduleDispatchId } },
      {
        localOnly: true,
      },
    );
  }

  /**
   * Hands a local scheduled start to the scheduler's instance, or a durable-agent
   * event to the instance executing its run. Returns undefined when the caller
   * should process the event.
   *
   * Mastra instances sharing an in-process pubsub join the same consumer
   * group, so any of them can receive a step of a run another one started.
   * Only the instance that started the run holds its live state (memory,
   * request-scoped tools, abort controller, call-time hooks); a sibling would
   * have to rebuild it from storage like a worker in another process. An
   * instance on another pubsub never received the run's events, so it is not
   * handed any.
   *
   * @internal
   */
  public __delegateWorkflowEvent(event: Event): Promise<WorkflowEventResult> | undefined {
    if (event.type === 'workflow.start' && typeof event.data?.localScheduleDispatchId === 'string') {
      const localStart = localScheduledStarts.get(event.data.localScheduleDispatchId);
      if (localStart && localStart.claimant.#pubsub.__rawBus() === this.#pubsub.__rawBus()) {
        // Some adapters fan local publishes out to every callback, even in the same group.
        const attempt = event.deliveryAttempt;
        const existing = localStart.deliveries.get(attempt);
        if (existing) return existing;
        const delivery = localStart.claimant.#consumeDelegatedWorkflowEvent(event);
        if (!delivery) return undefined;
        // Without an attempt number, the next redelivery uses the same key. Share the
        // in-flight result, but evict retryable failures and rejections before the worker nacks.
        const result =
          attempt === undefined
            ? delivery.then(
                outcome => {
                  if (!outcome.ok && outcome.retry) localStart.deliveries.delete(attempt);
                  return outcome;
                },
                error => {
                  localStart.deliveries.delete(attempt);
                  throw error;
                },
              )
            : delivery;
        localStart.deliveries.set(attempt, result);
        return result;
      }
    }
    if (!event.runId) return undefined;
    const context = new RequestContext<unknown>(Object.entries(event.data?.requestContext ?? {}));
    const execution = getExecutionClaimScope(context, event.runId, event.data?.parentWorkflow);
    if (!execution) return undefined;
    const bus = this.#pubsub.__rawBus();
    const owner = getExecutingInstances(execution.runId, execution.claim.executionId).find(
      instance => instance.#pubsub.__rawBus() === bus,
    );
    if (!owner || owner === this) return undefined;
    return owner.#consumeDelegatedWorkflowEvent(event);
  }

  #consumeDelegatedWorkflowEvent(event: Event): Promise<WorkflowEventResult> | undefined {
    const consumer = this.#workflowEventConsumer;
    if (!consumer) return undefined;
    const delivery = consumer(event);
    this.#inFlightDelegatedEvents.add(delivery);
    void delivery.then(
      () => this.#inFlightDelegatedEvents.delete(delivery),
      () => this.#inFlightDelegatedEvents.delete(delivery),
    );
    return delivery;
  }

  /**
   * Initialize and start workers. If `name` is provided, starts only
   * that worker. Otherwise starts all registered workers and subscribes
   * user-defined event listeners.
   *
   * When the orchestration worker is among them, this also starts the
   * workflow recovery loop (unless `recovery.workflows` is `'off'`): every
   * `recovery.workflowScanIntervalMs` it restarts default-engine runs whose
   * instance stopped, by the rule of {@link Mastra.restartAllActiveWorkflowRuns}.
   * Instances sharing a store elect one leader through a run lease; the others'
   * ticks only try to take that role, which they get once the leader's
   * `stopWorkers()` releases it or its lease lapses. The leader's loop looks
   * only at the workflows it registers, and the runs it restarts execute on
   * it. The loop never restarts evented runs, and doesn't run on a store
   * without run fencing.
   */
  public async startWorkers(name?: string): Promise<void> {
    // shutdown() is final: an instance being torn down starts nothing.
    if (this.#shuttingDown) return;

    // Initialize storage before any read so adapters that open/create their
    // stores in init() are ready. The scheduler warm-up tick also persists a
    // workflow snapshot on start(), which can race a lazy init() that creates
    // `mastra_workflow_snapshot` ("no such table" on SQL stores, see #17905).
    // init() is idempotent and a no-op when disabled.
    if (this.#storage) {
      await this.#storage.init();
    }

    this.#initializeDurableAgents();
    // Workers can pick up a durable experiment started by another process, so
    // register its workflow before they consume events.
    await this.__ensureExperimentWorkflow();

    // Skip the boot probe when it cannot affect startup. Besides avoiding an
    // unnecessary query, this preserves request-scoped storage behavior from
    // #20550.
    const schedulerSelected =
      !this.#schedulerDisabled() && (!this.#workerFilter || this.#workerFilter.has('scheduler'));
    const schedulerForcedByFilter = schedulerSelected && (this.#workerFilter?.has('scheduler') ?? false);

    // Subscribe before probing so a schedule committed during boot cannot fall
    // between the probe and subscription.
    if (!name && schedulerSelected && this.#storage && !this.#findSchedulerWorker()?.isRunning) {
      try {
        await this.#wireSchedulerWakeSubscription();
      } catch (err) {
        // The wake subscription is a cross-process hint; the boot probe and
        // `scheduler.enabled` remain the durable paths. Don't let a pubsub
        // failure on this one topic keep every other worker from starting.
        this.#logger?.warn?.(
          'Failed to subscribe to scheduler wake events; scheduler will not wake on demand',
          err as any,
        );
      }
    }

    if (!name && schedulerSelected && !this.#schedulerRequested && !schedulerForcedByFilter) {
      await this.#detectPersistedSchedulerWork();
    }

    // Do not create the polling worker until work exists. An explicit
    // MASTRA_WORKERS=scheduler filter remains an unconditional opt-in for
    // dedicated scheduler processes.
    if (!name && (this.#shouldEnableScheduler() || schedulerForcedByFilter) && this.#storage) {
      if (!this.#findAgentScheduleWorker()) {
        const { AgentScheduleWorker } = await import('../schedules/worker');
        const asw = new AgentScheduleWorker();
        asw.__registerMastra(this);
        this.#workers.push(asw);
      }
      if (!this.#findSchedulerWorker()) {
        // A filter-selected scheduler is dedicated: keep it polling like an
        // explicitly enabled one, since it may share no pubsub with producers.
        const sw = new SchedulerWorker(
          schedulerForcedByFilter ? { ...this.#schedulerConfig, enabled: true } : this.#schedulerConfig,
        );
        sw.__registerMastra(this);
        this.#workers.push(sw);
      }
    }

    const deps: WorkerDeps = {
      pubsub: this.#pubsub,
      storage: this.#storage!,
      logger: this.#logger as unknown as IMastraLogger,
      mastra: this,
    };

    let targets: MastraWorker[];
    if (name) {
      targets = this.#workers.filter(w => w.name === name);
      if (targets.length === 0) {
        throw new Error(`Worker "${name}" not found. Available: ${this.#workers.map(w => w.name).join(', ')}`);
      }
    } else if (this.#workerFilter) {
      targets = this.#workers.filter(w => this.#workerFilter!.has(w.name));
      if (targets.length === 0) {
        this.#logger?.warn?.(
          `MASTRA_WORKERS=${[...this.#workerFilter].join(',')} did not match any registered workers (have: ${this.#workers.map(w => w.name).join(', ')})`,
        );
      }
    } else {
      targets = this.#workers;
    }
    // Start selected agent-schedule consumers before anything else, including a
    // scheduler supplied via `workers`: its eager first tick publishes fires
    // that are lost if nothing is subscribed yet (#32666).
    targets = [
      ...targets.filter(w => w.name === 'agent-schedule'),
      ...targets.filter(w => w.name !== 'agent-schedule'),
    ];

    // Rehydrate persisted workflow definitions (after storage.init() above).
    if (this.#storage) {
      await this.#loadDynamicWorkflows();
    }

    // When explicitly starting the backgroundTasks worker (e.g.
    // `startWorkers('backgroundTasks')`), upgrade a producer-mode manager to
    // full mode so the worker can subscribe to dispatch events. Without this,
    // a manager created at construction time as 'producer' (because
    // MASTRA_WORKERS excluded backgroundTasks) would be reused by the worker
    // but never subscribe to the dispatch topic.
    if (
      name === 'backgroundTasks' &&
      this.#backgroundTaskManager &&
      this.#backgroundTaskManager.config.mode === 'producer'
    ) {
      await this.#backgroundTaskManager.shutdown();
      this.#backgroundTaskManager = undefined;
      this.#ensureBackgroundTaskManager('full');
    }

    for (const worker of targets) {
      // A sequential repeated `startWorkers()` must not reinitialize a worker
      // that is already running: `SchedulerWorker.init()` replaces its
      // scheduler with a fresh, never-started instance, so `stopWorkers()`
      // would stop the replacement and orphan the original tick loop (#31010).
      // Guard before `init()`, matching the lazy startup path. A start still in
      // flight is awaited so this call doesn't report success before it lands.
      if (worker.isRunning) {
        await worker.whenStarted();
        continue;
      }
      // shutdown() began while this start was still loading.
      if (this.#shuttingDown) return;
      await worker.init(deps);
      await worker.start();
    }

    // For push-mode pubsubs (e.g. EventEmitterPubSub) there is no
    // OrchestrationWorker pulling events — wire handleWorkflowEvent directly
    // to the pubsub so workflow events still get processed in-process.
    if (!name) {
      await this.#wirePushWorkflowSubscription();
    }

    // Subscribe user-defined event listeners (non-workflow topics, or legacy inline WEP)
    // Only when starting all workers (not when targeting a specific one).
    // Idempotent: skip pairs we've already subscribed.
    if (!name) {
      for (const topic in this.#events) {
        if (!this.#events[topic]) {
          continue;
        }

        const listeners = Array.isArray(this.#events[topic]) ? this.#events[topic] : [this.#events[topic]];
        for (const listener of listeners) {
          const cb = this.#ackingTopicListener(listener);
          const alreadySubscribed = this.#userEventSubscriptions.some(sub => sub.topic === topic && sub.cb === cb);
          if (alreadySubscribed) continue;
          await this.#pubsub.subscribe(topic, cb);
          this.#userEventSubscriptions.push({ topic, cb });
        }
      }
    }

    // Track that the boot path has executed at least once so subsequent
    // runtime signals (e.g. `mastra.schedules.create()`) know whether they need
    // to lazily inject + start additional workers themselves.
    this.#workersStarted = true;

    // A wake event (or a local `schedules.create()`) that landed while this
    // method was running only flipped the request flag, because injecting
    // workers mid-boot would race the start loop above. Honor it now.
    if (!name && this.#schedulerRequested && !this.#findSchedulerWorker()) {
      await this.#ensureSchedulingWorkersStarted();
    }

    // An instance that handles workflow events can restart a stopped run, so it runs the recovery loop.
    const handlesWorkflowEvents = name
      ? name === 'orchestration'
      : !this.#workerFilter || this.#workerFilter.has('orchestration');
    if (handlesWorkflowEvents) {
      this.#startWorkflowRecoveryLoop();
    }
  }

  /**
   * Wire `handleWorkflowEvent` directly to the pubsub when it is push-only
   * (no pull mode for an OrchestrationWorker to drive). Idempotent — no-op
   * when the pubsub supports pull or the subscription already exists.
   * Shared by `startWorkers()` and `__ensureExecutionWorkersStarted()`.
   */
  async #wirePushWorkflowSubscription(): Promise<void> {
    const modes = this.#pubsub.supportedModes ?? ['pull'];
    const pushOnly = modes.includes('push') && !modes.includes('pull');
    if (pushOnly && !this.#pushSubscription) {
      // Tracked so a concurrent stopWorkers() drain waits for the acknowledgement too.
      const track = (delivery: Promise<unknown>) => {
        this.#inFlightPushEvents.add(delivery);
        void delivery.finally(() => this.#inFlightPushEvents.delete(delivery));
      };
      const cb: EventCallback = (event, ack, nack) => {
        // On a push transport shared with other processes (e.g. Mastra Code
        // sessions on a UnixSocketPubSub), each event broadcast on
        // `workflows` goes to one process in the orchestration group, the
        // same as the OrchestrationWorker's pull group. Events for internal
        // workflows stay local (the pubsub proxy publishes them
        // `localOnly`), but skip any that still arrive for a workflow this
        // process registers in neither the internal nor the public registry.
        // Without this guard the WEP would publish workflow.fail,
        // propagating through workflows-finish and erroneously
        // terminating the correct process's run.
        const data = event.data as Record<string, unknown> | undefined;
        const wfId = data?.workflowId as string | undefined;
        const rId = data?.runId as string | undefined;
        try {
          this.#initializeDurableAgents();
        } catch (error) {
          this.#logger.error('Failed to initialize durable agents for push delivery', { error });
          if (nack) track(nack().catch(err => this.#logger.error('Error nacking workflow event', err)));
          return;
        }
        const delegated = this.__delegateWorkflowEvent(event);
        if (!delegated && wfId && rId && !this.#ownsWorkflow(wfId, rId, data?.parentWorkflow)) {
          if (ack) {
            track(ack().catch(err => this.#logger?.error?.('Error acking skipped workflow event', err)));
          }
          return;
        }

        const inFlight = (delegated ?? this.handleWorkflowEvent(event))
          .then(result => {
            if (result.ok) {
              if (ack) {
                return ack().catch(err =>
                  this.#logger?.error?.('Error acking workflow event in push subscription', err),
                );
              }
              return;
            }
            // Non-ok result: ask the transport to redeliver (nack) when the
            // handle layer says retry. The WEP tracks per-event delivery
            // attempts and eventually returns `retry: false` to break the
            // loop and surface a terminal workflow.fail. For terminal
            // failures we ack so the event is dropped from the transport.
            if (result.retry) {
              if (nack) {
                return nack().catch(err =>
                  this.#logger?.error?.('Error nacking workflow event in push subscription', err),
                );
              }
              // Transport does not support nack. Do NOT ack — acking a
              // retryable failure would drop the event and silently lose
              // the workflow run. Log and let the transport's own delivery
              // semantics decide (most non-ack transports redeliver until
              // explicitly acked).
              this.#logger?.error?.('Retryable workflow event cannot be requeued because nack is unavailable', {
                type: event.type,
                runId: event.runId,
              });
              return;
            }
            if (ack) {
              return ack().catch(err =>
                this.#logger?.error?.('Error acking terminal workflow event in push subscription', err),
              );
            }
          })
          .catch(err => this.#logger?.error?.('Unhandled error in workflow event push subscription', err));
        track(inFlight);
      };
      await this.#pubsub.subscribe('workflows', cb, { group: ORCHESTRATION_GROUP });
      this.#pushSubscription = { topic: 'workflows', cb };
      this.__registerWorkflowEventConsumer(event => this.handleWorkflowEvent(event));
    }
  }

  /**
   * Ensure the execution-side machinery — the `orchestration` and
   * `backgroundTasks` workers, plus the push-mode workflow subscription —
   * is running. Called lazily by {@link BackgroundTaskManager} when a task
   * is dispatched or resumed, so background tasks execute in "library mode"
   * where nothing ever calls `startWorkers()` (no server, no `mastra dev`;
   * see #19339).
   *
   * Deliberately narrower than `startWorkers()`: it never injects or starts
   * the scheduler/agent-schedule workers and never subscribes user event
   * listeners — dispatching a background task must not boot cron machinery
   * as a side effect.
   *
   * Honors the same opt-outs as the rest of the worker lifecycle:
   * `workers: false` / `MASTRA_WORKERS=false` (standalone-worker topologies
   * run their own worker processes, so this instance must not start local
   * ones) and the `MASTRA_WORKERS` name filter.
   *
   * The fast path is its own `#executionWorkersStarted` flag, NOT
   * `#workersStarted` — the latter is set by any `startWorkers(name)` call,
   * including partial named starts (e.g. `startWorkers('backgroundTasks')`)
   * that never start the orchestration worker or push wiring, which would
   * leave dispatched tasks stuck again. The pass itself is idempotent
   * (per-worker `isRunning` checks, idempotent push wiring), so running it
   * once after a full `startWorkers()` boot is a cheap no-op.
   *
   * @internal
   */
  async __ensureExecutionWorkersStarted(): Promise<void> {
    if (this.#executionWorkersStarted) return;
    if (this.#workersDisabled) return;
    if (this.#shuttingDown) return;
    // Memoize the in-flight startup so concurrent first dispatches on a cold
    // instance share one start instead of racing worker.init()/start().
    // Cleared on settle so a dispatch after stopWorkers() can start again.
    if (!this.#executionWorkersStartPromise) {
      // Lazy startup can be triggered from inside a durable run. The workers'
      // timers and subscriptions outlive it and must not carry its write fence.
      this.#executionWorkersStartPromise = runOutsideRunFenceScope(() => this.#startExecutionWorkers()).finally(() => {
        this.#executionWorkersStartPromise = undefined;
      });
    }
    await this.#executionWorkersStartPromise;
  }

  async #startExecutionWorkers(): Promise<void> {
    this.#initializeDurableAgents();
    // Storage init is memoized (see augmentWithInit) — cheap when already run.
    if (this.#storage) {
      await this.#storage.init();
    }

    const deps: WorkerDeps = {
      pubsub: this.#pubsub,
      storage: this.#storage!,
      logger: this.#logger as unknown as IMastraLogger,
      mastra: this,
    };

    for (const worker of this.#workers) {
      if (worker.name !== 'orchestration' && worker.name !== 'backgroundTasks') continue;
      if (this.#workerFilter && !this.#workerFilter.has(worker.name)) continue;
      if (worker.isRunning) {
        await worker.whenStarted();
        continue;
      }
      if (this.#shuttingDown) return;
      await worker.init(deps);
      await worker.start();
    }

    await this.#wirePushWorkflowSubscription();
    this.#executionWorkersStarted = true;
  }

  /**
   * Stop all running workers and unsubscribe event listeners.
   *
   * Workflow events already being processed are given up to
   * `options.drainTimeout` milliseconds (default 5000) to finish before the
   * pubsub is flushed.
   */
  public async stopWorkers(options?: WorkerStopOptions): Promise<void> {
    const drainTimeout = assertDrainTimeout(
      options?.drainTimeout ?? waitMs(DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS, 50),
      'stopWorkers',
    );
    // One deadline for the whole call. Each worker's transport drain and the
    // push-event drain below typically wait on the same stuck step, so giving
    // each phase the full budget would multiply the worst-case stop time.
    const deadline = Date.now() + drainTimeout;
    const remaining = () => Math.max(0, deadline - Date.now());
    // Block new lazy starts immediately. Runtime signals that arrive during
    // teardown still set their request flags, so a later startWorkers() can
    // honor them, but they must not resurrect workers behind a stopped instance.
    this.#workersStarted = false;
    // Released first, so another instance can lead recovery while this one drains.
    this.#stopWorkflowRecoveryLoop?.();
    await this.#releaseRecoveryLeader();

    // A runtime signal may have kicked off a lazy worker start that is still in
    // flight. Wait for it so the teardown below covers what it started —
    // otherwise the start can finish after this method returns, leaving workers
    // running and subscriptions wired behind a "stopped" instance. Failures are
    // already logged by the start paths; here they just mean there is less to
    // stop.
    while (this.#schedulingWorkersStartPromise) {
      await this.#schedulingWorkersStartPromise.catch(() => {});
    }
    while (this.#executionWorkersStartPromise) {
      await this.#executionWorkersStartPromise.catch(() => {});
    }

    // Stop accepting events sibling instances hand over before the workers stop,
    // so siblings process this instance's runs themselves from here on.
    this.#workflowEventConsumer = undefined;

    // Stop registered workers in reverse order
    for (const worker of [...this.#workers].reverse()) {
      if (worker.isRunning) {
        await worker.stop({ drainTimeout: remaining() });
      }
    }

    // Tear down the in-process push subscription wired during startWorkers().
    if (this.#pushSubscription) {
      await this.#pubsub.unsubscribe(this.#pushSubscription.topic, this.#pushSubscription.cb);
      this.#pushSubscription = undefined;
    }
    // Events already handed to handleWorkflowEvent() (directly or by a sibling
    // instance) keep running after the unsubscribe; wait for them so a step
    // mid-execution finishes (or publishes its next event) before pubsub is
    // flushed and storage closed.
    const inFlightEvents = [...this.#inFlightPushEvents, ...this.#inFlightDelegatedEvents];
    if (inFlightEvents.length > 0) {
      await this.#awaitBounded(
        Promise.allSettled(inFlightEvents),
        remaining(),
        `${inFlightEvents.length} in-flight workflow event(s)`,
      );
    }

    // Unsubscribe only the (topic, listener) pairs we actually registered in
    // startWorkers() — keeps stopWorkers() symmetric with startWorkers() and
    // avoids unsubscribing listeners that startWorkers never owned. Concurrent
    // because the pairs are independent, and a backend whose unsubscribe waits
    // on a blocking read would otherwise pay that wait once per pair.
    const batch = [...this.#userEventSubscriptions];
    const unsubscribed = await Promise.allSettled(batch.map(({ topic, cb }) => this.#pubsub.unsubscribe(topic, cb)));
    // Drop only the pairs that did unsubscribe, so a later startWorkers()
    // subscribes them again. A pair whose unsubscribe failed stays for the next
    // stopWorkers() to retry, and so does one that startWorkers() registered
    // while this batch was running.
    const removed = new Set(batch.filter((_, index) => unsubscribed[index]!.status === 'fulfilled'));
    this.#userEventSubscriptions = this.#userEventSubscriptions.filter(subscription => !removed.has(subscription));
    const failed = unsubscribed.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    await this.#unwireSchedulerWakeSubscription();

    await this.#pubsub.flush();
    this.#executionWorkersStarted = false;
    // Workers are gone again, so a stranded workflow event should warn again.
    this.#warnedStrandedLocalWorkflowIds.clear();
  }

  /**
   * Stop the orchestration worker ahead of the rest of shutdown: it stops reading workflow events and waits, until
   * `deadline`, for the ones it is handling. Another process on the same pubsub takes the events published from
   * then on.
   */
  async #stopWorkflowIntake(deadline: number): Promise<void> {
    // Without redelivery no other process is known to pick the events up, so stopping would only stall the runs.
    if (!this.#pubsub.__rawBus().redeliversUnacked) return;
    this.#workflowIntakeStopped = true;
    // Together: a custom `workers` list can hold more than one, and one left running while another drains keeps
    // taking events.
    const drainTimeout = Math.max(0, deadline - Date.now());
    await Promise.all(
      this.#workers
        .filter(worker => worker.name === 'orchestration' && worker.isRunning)
        .map(async worker => {
          try {
            await worker.stop({ drainTimeout });
          } catch (error) {
            this.#logger?.error('Failed to stop taking workflow events during shutdown', { error });
          }
        }),
    );
  }

  /**
   * Hand back the thread runs this Mastra still holds once its durable executions are abandoned: announce each run's
   * end, stop its lease renewal and release its thread lease, so another process can take the thread right away.
   */
  async #shutdownThreadRuns(deadline: number): Promise<void> {
    // Agents can carry their own pubsub; thread runs live in a separate runtime state per pubsub.
    const pubsubs = new Set<PubSub | undefined>([this.pubsub]);
    for (const agent of Object.values(this.#agents as Record<string, Agent<any>>)) {
      if (typeof agent?.getPubSub === 'function') pubsubs.add(agent.getPubSub());
    }
    const abortGraceMs = Math.max(SHUTDOWN_THREAD_RUN_ABORT_GRACE_MIN_MS, deadline - Date.now());
    const executesElsewhere = (runId: string) => isDurableAgentExecutionDetached(this, runId);
    const results = await this.#awaitBounded(
      Promise.allSettled(
        [...pubsubs].map(pubsub =>
          agentThreadStreamRuntime.shutdown(pubsub, this, { abortGraceMs, executesElsewhere }),
        ),
      ),
      abortGraceMs + 1_000,
      'thread run handback',
    );
    results?.forEach(result => {
      if (result.status === 'rejected') {
        this.#logger?.error('Handing back thread runs failed during shutdown', { error: result.reason });
      }
    });
  }

  /**
   * Await an already-started promise for at most `timeoutMs`. Returns its value
   * when it settles in time, or `undefined` after logging a warning when the
   * budget is exhausted — the work keeps running in the background so teardown
   * stays best-effort but bounded.
   */
  async #awaitBounded<T>(
    promise: Promise<T>,
    timeoutMs: number,
    description: string,
    timeoutMessage = `Shutdown drain timed out after ${timeoutMs}ms; abandoning ${description}`,
  ): Promise<T | undefined> {
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        promise.then(value => ({ timedOut: false as const, value })),
        new Promise<{ timedOut: true }>(resolve => {
          timeoutHandle = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
        }),
      ]);
      if (outcome.timedOut) {
        this.#logger?.warn(timeoutMessage);
        return undefined;
      }
      return outcome.value;
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }

  /**
   * Release the module-level hooks this instance registered in its constructor.
   * The scorer hook is added to a shared emitter that never drops handlers on
   * its own, so short-lived internal/ephemeral Mastras must call this on teardown
   * or their handler keeps firing (and failing to resolve the scorer) on every
   * scorer run for the rest of the process. Idempotent.
   * @internal
   */
  __unregisterHooks(): void {
    if (this.#onScorerHook) {
      deregisterHook(AvailableHooks.ON_SCORER_RUN, this.#onScorerHook);
      this.#onScorerHook = undefined;
    }
  }

  /**
   * @deprecated Use {@link Mastra.startWorkers} instead. Will be removed in a
   * future release.
   */
  public async startEventEngine(name?: string): Promise<void> {
    return this.startWorkers(name);
  }

  /**
   * @deprecated Use {@link Mastra.stopWorkers} instead. Will be removed in a
   * future release.
   */
  public async stopEventEngine(): Promise<void> {
    return this.stopWorkers();
  }

  /**
   * Retrieves a registered gateway by its key.
   *
   * @throws {MastraError} When the gateway with the specified key is not found
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   gateways: {
   *     myGateway: new CustomGateway()
   *   }
   * });
   *
   * const gateway = mastra.getGateway('myGateway');
   * ```
   */
  public getGateway(key: string): MastraModelGatewayInterface {
    const gateway = this.#gateways?.[key];
    if (!gateway) {
      const error = new MastraError({
        id: 'MASTRA_GET_GATEWAY_BY_KEY_NOT_FOUND',
        domain: ErrorDomain.MASTRA,
        category: ErrorCategory.USER,
        text: `Gateway with key ${key} not found`,
        details: {
          status: 404,
          gatewayKey: key,
          gateways: Object.keys(this.#gateways ?? {}).join(', '),
        },
      });
      this.#logger?.trackException(error);
      throw error;
    }
    return gateway;
  }

  /**
   * Retrieves a registered gateway by its ID.
   *
   * Searches through all registered gateways and returns the one whose ID matches.
   * If a gateway doesn't have an explicit ID, its name is used as the ID.
   *
   * @throws {MastraError} When no gateway with the specified ID is found
   *
   * @example
   * ```typescript
   * class CustomGateway extends MastraModelGateway {
   *   readonly id = 'custom-gateway-v1';
   *   readonly name = 'Custom Gateway';
   *   // ...
   * }
   *
   * const mastra = new Mastra({
   *   gateways: {
   *     myGateway: new CustomGateway()
   *   }
   * });
   *
   * const gateway = mastra.getGatewayById('custom-gateway-v1');
   * ```
   */
  public getGatewayById(id: string): MastraModelGatewayInterface {
    const gateways = this.#gateways ?? {};
    for (const gateway of Object.values(gateways)) {
      if (getGatewayId(gateway) === id) {
        return gateway;
      }
    }

    const error = new MastraError({
      id: 'MASTRA_GET_GATEWAY_BY_ID_NOT_FOUND',
      domain: ErrorDomain.MASTRA,
      category: ErrorCategory.USER,
      text: `Gateway with ID ${id} not found`,
      details: {
        status: 404,
        gatewayId: id,
        availableIds: Object.values(gateways)
          .map(g => getGatewayId(g))
          .join(', '),
      },
    });
    this.#logger?.trackException(error);
    throw error;
  }

  /**
   * Returns all registered gateways as a record keyed by their registration keys.
   *
   * Gateways can be plain objects that satisfy `MastraModelGatewayInterface` or
   * classes that extend `MastraModelGateway`.
   *
   * @example
   * ```typescript
   * import { createOpenAICompatible } from '@ai-sdk/openai-compatible-v6';
   * import { MastraModelGateway, type MastraModelGatewayInterface } from '@mastra/core/llm';
   *
   * const plainGateway: MastraModelGatewayInterface = {
   *   id: 'plain-gateway',
   *   name: 'Plain Gateway',
   *   async fetchProviders() { return {}; },
   *   buildUrl() { return undefined; },
   *   async getApiKey() { return ''; },
   *   resolveLanguageModel(args) { return createOpenAICompatible({ name: args.providerId, apiKey: args.apiKey }).chatModel(args.modelId); },
   * };
   *
   * class ClassGateway extends MastraModelGateway {
   *   readonly id = 'class-gateway';
   *   readonly name = 'Class Gateway';
   *   // Implement fetchProviders, buildUrl, getApiKey, and resolveLanguageModel.
   * }
   *
   * const mastra = new Mastra({
   *   gateways: {
   *     plain: plainGateway,
   *     class: new ClassGateway(),
   *   },
   * });
   *
   * const allGateways = mastra.listGateways();
   * console.log(Object.keys(allGateways ?? {})); // ['plain', 'class']
   * ```
   */
  public listGateways(): Record<string, MastraModelGatewayInterface> | undefined {
    return this.#gateways;
  }

  /**
   * Adds a new gateway to the Mastra instance.
   *
   * This method allows dynamic registration of gateways after the Mastra instance
   * has been created. Gateways enable access to LLM providers through custom
   * authentication and routing logic.
   *
   * If no key is provided, the gateway's ID will be used as the key.
   *
   * @example Plain object gateway
   * ```typescript
   * import type { MastraModelGatewayInterface } from '@mastra/core/llm';
   *
   * const customGateway: MastraModelGatewayInterface = {
   *   id: 'custom-gateway-v1',
   *   name: 'Custom Gateway',
   *   async fetchProviders() {
   *     return {
   *       myProvider: {
   *         name: 'My Provider',
   *         models: ['model-1', 'model-2'],
   *         apiKeyEnvVar: 'MY_API_KEY',
   *         gateway: 'custom-gateway-v1',
   *       },
   *     };
   *   },
   *   buildUrl() {
   *     return 'https://api.myprovider.com/v1';
   *   },
   *   async getApiKey() {
   *     return process.env.MY_API_KEY || '';
   *   },
   *   async resolveLanguageModel({ modelId, providerId, apiKey }) {
   *     const provider = createOpenAICompatible({
   *       name: providerId,
   *       apiKey,
   *       baseURL: this.buildUrl(),
   *       supportsStructuredOutputs: true,
   *     });
   *     return provider.chatModel(modelId);
   *   },
   * };
   *
   * const mastra = new Mastra();
   * mastra.addGateway(customGateway);
   * ```
   *
   * @example Convenience base class
   * ```typescript
   * import { MastraModelGateway } from '@mastra/core/llm';
   *
   * class CustomGateway extends MastraModelGateway {
   *   readonly id = 'custom-gateway-v1';
   *   readonly name = 'Custom Gateway';
   *
   *   // Implement fetchProviders, buildUrl, getApiKey, and resolveLanguageModel.
   * }
   *
   * mastra.addGateway(new CustomGateway(), 'customKey');
   * ```
   */
  public addGateway(gateway: MastraModelGatewayInterface, key?: string): void {
    if (!gateway) {
      throw createUndefinedPrimitiveError('gateway', gateway, key);
    }
    const gatewayKey = key || getGatewayId(gateway);
    const gateways = this.#gateways as Record<string, MastraModelGatewayInterface>;
    if (gateways[gatewayKey]) {
      return;
    }

    gateways[gatewayKey] = gateway;

    // Register custom gateways with the registry for type generation
    this.#syncGatewayRegistry();
  }

  /**
   * Sync custom gateways with the GatewayRegistry for type generation
   * @private
   */
  #syncGatewayRegistry(): void {
    try {
      // Only sync in dev mode (when MASTRA_DEV is set)
      if (process.env.MASTRA_DEV !== 'true' && process.env.MASTRA_DEV !== '1') {
        return;
      }

      // Trigger sync immediately (non-blocking, but logs progress)
      import('../llm/model/provider-registry.js')
        .then(async ({ GatewayRegistry }) => {
          const registry = GatewayRegistry.getInstance();
          const customGateways = Object.values(this.#gateways || {});
          registry.registerCustomGateways(customGateways);

          // Log that we're syncing
          const logger = this.getLogger();
          logger.info('🔄 Syncing custom gateway types...');

          // Trigger a sync to regenerate types
          await registry.syncGateways(true);

          logger.info('✅ Custom gateway types synced! Restart your TypeScript server to see autocomplete.');
        })
        .catch(err => {
          const logger = this.getLogger();
          logger.debug('Gateway registry sync skipped:', err);
        });
    } catch (err) {
      // Silent fail - this is a dev-only feature
      const logger = this.getLogger();
      logger.debug('Gateway registry sync failed:', err);
    }
  }

  /**
   * Gracefully shuts down the Mastra instance and cleans up all resources.
   *
   * This method performs a clean shutdown of all Mastra components, including:
   * - tracing registry and all tracing instances
   * - Event engine and pub/sub system
   * - registered workspaces (sandbox processes, filesystem handles, LSP, browser)
   * - Channel connections (gateways, sockets, and polling)
   * - All registered components and their resources
   *
   * It's important to call this method when your application is shutting down
   * to ensure proper cleanup and prevent resource leaks.
   *
   * @example
   * ```typescript
   * const mastra = new Mastra({
   *   agents: { myAgent },
   *   workflows: { myWorkflow }
   * });
   *
   * // Graceful shutdown on SIGINT
   * process.on('SIGINT', async () => {
   *   await mastra.shutdown();
   *   process.exit(0);
   * });
   * ```
   *
   * In-flight evented workflow runs (including durable agent runs) started
   * through this instance are given up to `drainTimeout` milliseconds
   * (default 5000) to reach a terminal or suspended state before workers and
   * pubsub subscriptions are torn down. Runs that do not settle within the
   * window are abandoned with a warning. Durable agent runs using the default
   * snapshot policy persist a `running` checkpoint at each step boundary they
   * reach during the drain. An abandoned durable agent run then stops without
   * writing and is released. It can be recovered only if a checkpoint was
   * persisted.
   *
   * Agent thread runs this instance still holds are then handed back. A run
   * still executing is aborted so it starts no further steps, and other
   * processes watching its thread see it end; its partial response is not
   * saved. A run parked on a tool approval or suspension stays parked and
   * resumable. Either way the thread lease is released right away instead of
   * at expiry, so another process can use the thread immediately. Release is
   * best-effort: if an aborted run doesn't stop in time (for example, a tool
   * call that ignores the abort), or the lease backend doesn't answer or
   * fails the release, the lease is kept until it expires. Handing runs back can take up to about 1.5 seconds past
   * `drainTimeout`.
   *
   * Channel connections close after the runs, so a run that drains can still post its reply. Gateway
   * sessions (Discord, iMessage) end as soon as shutdown starts. Sockets and polling close
   * after runs are handed back, which can take up to 2 more seconds when a platform is still
   * connecting or a polled message is still being handled.
   *
   * On a pubsub that redelivers unacknowledged events (`PubSub.redeliversUnacked`)
   * the instance first stops taking workflow events, so it starts no further
   * steps of evented runs and another process continues them. The steps it is
   * executing still get `drainTimeout` to finish, and the runs it started are
   * still awaited within the same window while they finish elsewhere. With no
   * other process, those runs continue when the next one starts. Pass
   * `drain: 'run'` to keep taking workflow events until the window ends. Other
   * pubsubs always behave that way.
   */
  async shutdown(options?: { drainTimeout?: number; drain?: 'run' | 'step' }): Promise<void> {
    const drainTimeout = assertDrainTimeout(
      options?.drainTimeout ?? waitMs(DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS, 50),
      'shutdown',
    );

    // `drainTimeout` is a single deadline shared by every drain in this method
    // (evented runs here, then worker transports and push events inside
    // stopWorkers()). They all end up waiting on the same in-flight steps, so a
    // stuck step must only be charged once — the deployer's shutdown deadline
    // is sized as `drainTimeout + fixed teardown`, and stacking would break it.
    const deadline = Date.now() + drainTimeout;

    // A pending durable-agent recovery re-check must not start a run while the
    // instance drains. One already under way may still be claiming its run, so
    // the drain below waits for it like a run: what it claims is then drained
    // or abandoned, not left claimed until the claim expires.
    this.#shuttingDown = true;
    this.#durableRecoveryRechecks.forEach(timer => clearTimeout(timer));
    this.#durableRecoveryRechecks.clear();
    // A pass in flight is drained below; stopWorkers() releases the recovery leader row after it.
    this.#stopWorkflowRecoveryLoop?.();

    // Take no new gateway messages while draining. Runs that drain can still post their replies.
    this.__channelConnections.forEach(connection => connection.stopGateway());

    // The scorer hook lives on a process-global emitter. Release it before any
    // awaited teardown so even a later cleanup failure cannot retain this
    // Mastra instance and its full component graph.
    this.__unregisterHooks();

    if (options?.drain !== 'run') {
      await this.#stopWorkflowIntake(deadline);
    }

    // Evented workflow runs (plain and durable-agent) only progress while the
    // `workflows` subscriptions below are alive, so let them settle first.
    // Durable workflows may also still be persisting their next terminal or
    // suspended snapshot; storage stays open until after this drain either way.
    // Workers stay up during this drain, so a run can still be started while
    // we wait (an in-flight request handler, a scheduler tick, a step that
    // starts another run). Re-snapshot until nothing is left or the deadline
    // passes rather than gating new runs, which would turn those callers into
    // errors mid-shutdown.
    // Each promise is awaited at most once: the durable-agent registry can keep
    // returning a settled execution, which would otherwise spin this loop.
    const awaited = new Set<Promise<unknown>>();
    for (;;) {
      const pendingRuns = [
        ...this.#activeEventedRuns,
        ...getActiveDurableAgentWorkflowExecutions(this),
        ...this.#durableRecoveryRechecksInFlight,
        // A recovery pass still reading the store, for example a boot pass when a deploy stops the instance.
        ...(this.#recoveryPass ? [this.#recoveryPass] : []),
      ].filter(run => !awaited.has(run));
      if (pendingRuns.length === 0) break;
      pendingRuns.forEach(run => awaited.add(run));
      const drained = await this.#awaitBounded(
        Promise.allSettled(pendingRuns),
        Math.max(0, deadline - Date.now()),
        `${pendingRuns.length} in-flight evented workflow run(s)`,
      );
      if (!drained) break;
      drained.forEach(result => {
        if (result.status === 'rejected') {
          this.#logger?.error('Evented workflow run failed during shutdown', {
            error: result.reason,
          });
        }
      });
    }

    // A durable-agent execution still running now would keep its run claimed
    // until the claim expires. Stop it without writing and release the run, so
    // the next boot recovers it right away. Storage must still be open.
    await abandonDurableAgentExecutions(this);

    // Hand back the thread runs this instance still holds: announce each run's end to observers in other
    // processes and release its thread lease, so the thread is free right away instead of after the lease
    // lapses. Pubsub must still be open.
    await this.#shutdownThreadRuns(deadline);

    // No run has a reply left to post. Pubsub and storage must still be open: a message being
    // handled uses both. Each stop is bounded.
    await Promise.all([...this.#connectedChannels()].map(channels => channels.__stop()));

    // The shared BackgroundTaskWorker deliberately delegates manager ownership
    // to Mastra. Stop the manager while workers, pubsub, and storage are still
    // available so it can abort active tasks, preserve retry recovery, and
    // remove its subscriptions.
    if (this.#backgroundTaskManager) {
      await this.#backgroundTaskManager.shutdown({ deadline });
    }

    // SchedulerWorker is stopped as part of stopWorkers().
    await this.stopWorkers({ drainTimeout: Math.max(0, deadline - Date.now()) });

    // Stop — don't destroy — registered workspaces. Remote sandboxes
    // suspend/pause and stay resumable across process restarts, and
    // LocalSandbox.stop() kills its background processes, so nothing leaks.
    // Callers that want a full teardown destroy workspaces explicitly via
    // removeWorkspace(id, { destroy: true }) or workspace.destroy().
    const workspaceIds = Object.keys(this.#workspaces);
    const teardownResults = await Promise.allSettled(
      workspaceIds.map(async id => {
        const entry = this.#workspaces[id];
        if (!entry) return;
        await entry.workspace.stop();
        await this.removeWorkspace(id);
      }),
    );
    teardownResults.forEach((result, index) => {
      if (result.status === 'rejected') {
        this.#logger?.error('Failed to tear down workspace during shutdown', {
          workspaceId: workspaceIds[index],
          error: result.reason,
        });
      }
    });

    // Tear down hosted Harnesses (interval handlers, workspaces) before closing storage,
    // since teardown may still flush to the shared store.
    const harnessKeys = Object.keys(this.#harnesses);
    const harnessTeardown = await Promise.allSettled(harnessKeys.map(key => this.#harnesses[key]!.destroy()));
    harnessTeardown.forEach((result, index) => {
      if (result.status === 'rejected') {
        this.#logger?.error('Failed to destroy harness during shutdown', {
          harnessKey: harnessKeys[index],
          error: result.reason,
        });
      }
    });

    // Runs, workers and harnesses can no longer start memory work, but work they started may still be
    // writing in the background (for example a buffered observation). Join it while storage is open.
    // Past the deadline the rest of teardown runs anyway, and unfinished memory writes may fail.
    await this.#settleMemories(deadline);

    // Close MCP server connections (proxies disconnect their underlying MCP
    // clients here). This runs after workers and runs have drained so no tool
    // call is in flight, but before pubsub and storage close.
    if (this.#mcpServers) {
      const mcpKeys = Object.keys(this.#mcpServers);
      const mcpTeardown = await Promise.allSettled(
        mcpKeys.map(async key => {
          const server = (this.#mcpServers as Record<string, MCPServerBase>)[key];
          if (server && typeof server.close === 'function') {
            await server.close();
          }
        }),
      );
      mcpTeardown.forEach((result, index) => {
        if (result.status === 'rejected') {
          this.#logger?.error('Failed to close MCP server during shutdown', {
            mcpServerKey: mcpKeys[index],
            error: result.reason,
          });
        }
      });
    }

    // Workers and runs are stopped, so nothing publishes anymore. Close transports
    // that hold connections (e.g. Redis) so they don't keep the process alive.
    const pubsub = this.#pubsub as PubSub & { close?: () => Promise<void> };
    if (typeof pubsub.close === 'function') {
      try {
        await pubsub.close();
      } catch (error) {
        this.#logger?.error('Failed to close pubsub during shutdown', { error });
      }
    }

    // Flush observability exporters while their storage is still open.
    await this.#observability.shutdown();

    // Close storage to release OS file handles (critical on Windows: open WAL/shm
    // handles cause EBUSY when callers try to fs.rm the storage dir after shutdown).
    if (this.#storage?.close) {
      await this.#storage.close();
    }

    this.#logger?.info('Mastra shutdown completed');
  }

  // This method is only used internally for server hnadlers that require temporary persistence
  public get serverCache() {
    return this.#serverCache;
  }
}

// Publish the constructor so `Agent`'s ephemeral-Mastra path can build one
// without a static `agent → mastra` runtime import (which would re-create the
// init cycle documented in `agent/agent.ts`). Runs once, after the class above
// is initialized. See `./mastra-ctor-holder`.
__registerMastraCtor(Mastra);
