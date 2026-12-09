/**
 * `FactoryIntegration` — the common contract for pluggable web integrations
 * (GitHub, Linear, third-party).
 *
 * Each integration is a self-contained class: the deploy entry
 * (`src/mastra/index.ts`) reads that integration's env vars ONCE, constructs
 * an instance with explicit credentials, and passes it to `MastraFactory`
 * via `integrations: [...]`. The factory registers the pieces each instance
 * provides — HTTP routes, agent/session tools, diagnostics — into the system.
 * No system code reads integration env vars or imports integration free
 * functions; everything downstream talks to instances through this interface.
 *
 * An absent integration means: its routes never mount, its tools never
 * register, diagnostics report "not configured", and the server boots fine.
 * Third parties add capabilities by implementing this same interface — no
 * factory changes required (the same capability-based philosophy as the
 * sandbox machine's `derive()` gate).
 */

import type { AuditEventRow } from '@internal/factory-contract';
import type { MastraCodeConfig, MountedMastraCode } from '@mastra/code-sdk';
import type { AgentChannels, AgentControllerChannelsConfig, ChannelAdapterConfig } from '@mastra/core/channels';
import type { InputProcessor, OutputProcessor } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import type { ApiRoute, IUserProvider } from '@mastra/core/server';
import type { FactoryStorage } from '@mastra/core/storage';
import type { MastraWorker } from '@mastra/core/worker';

import type { FactorySandbox } from '@mastra/core/workspace';
import type { BoardRegistry } from '../boards/index.js';
import type { IntakeItemLookup } from '../boards/intake-lookup.js';
import type { IntegrationBoardSetup } from '../boards/integration-board-setup.js';
import type { ProjectBoardSource } from '../boards/project-boards.js';
import type { Intake } from '../capabilities/intake.js';
import type { VersionControl } from '../capabilities/version-control.js';
import type { RouteAuth } from '../routes/route.js';
import type { NotRoutedLookup } from '../rules/event-rules.js';
import type { SessionRetirementCoordinator } from '../sandbox/session-retirement.js';
import type { StateSigner } from '../state-signing.js';
import type { AuditEmitter } from '../storage/domains/audit/domain.js';
import type { ChannelIdentityStorage } from '../storage/domains/channel-identity/base.js';
import type { ModelCredentialsStorage } from '../storage/domains/credentials/base.js';
import type { IntakeStorage } from '../storage/domains/intake/base.js';
import type { IntegrationStorageHandle } from '../storage/domains/integrations/base.js';
import type { MemorySettingsStorage } from '../storage/domains/memory-settings/base.js';
import type { ModelDefaultsStorage } from '../storage/domains/model-defaults/base.js';
import type { FactoryProjectsStorage } from '../storage/domains/projects/base.js';
import type { SourceControlStorageHandle } from '../storage/domains/source-control/base.js';
import type { VoiceSettingsStorage } from '../storage/domains/voice-settings/base.js';
import type { Card, FactoryRunBindingRecord, WorkItemsStorage } from '../storage/domains/work-items/base.js';
import type { FactoryRunEndInput } from '../tools/reports.js';
import type { IntakeRefreshScope, IntakeRefreshSummary } from './intake-refresh.js';
import type { CardSource } from './kept-cards.js';

/** A push to a repository linked to a project, as a version-control integration reports it. */
export interface RepositoryPushEvent {
  orgId: string;
  factoryProjectId: string;
  projectRepository: { id: string; inEnvironment: boolean };
  /** The pushed git ref, for example `refs/heads/main`. */
  ref: string;
  /** The repository's default branch as the provider reports it. */
  defaultBranch: string;
}

/** Factory-owned hooks integrations may invoke. */
export interface IntegrationHooks {
  emitAudit?: AuditEmitter['emit'];
  /** Hand a push off for an environment build; never blocks the webhook and never throws. */
  onRepositoryPush?: (event: RepositoryPushEvent) => void;
}

/**
 * Tool records integrations contribute — the same static-record shape the
 * SDK's `extraTools` accepts, so the factory can merge every integration's
 * tools into one dynamic tool set.
 */
export type IntegrationTools = Extract<NonNullable<MastraCodeConfig['extraTools']>, Record<string, unknown>>;

/** The settings a {@link FactoryIntegration.beforeWorkItemRun} hook may write on a run's memory thread. */
export interface WorkItemRunThread {
  setSettingOn(args: { threadId: string; key: string; value: unknown }): Promise<void>;
}

export interface IntegrationPostToolContext {
  toolName: string;
  input: unknown;
  output?: unknown;
  error?: unknown;
  context: unknown;
}

/**
 * Everything the factory hands an integration when collecting its routes.
 * Built once per boot in `MastraFactory.prepare()`.
 */
export interface IntegrationContext {
  /** Host auth seam — integration routes resolve callers through this. */
  auth: RouteAuth;
  /** Optional user directory for resolving persisted user ids to display profiles. */
  users?: Pick<IUserProvider, 'getUser' | 'getUsers'>;
  /**
   * The deploy's sandbox callback for per-project and per-session
   * sandboxes. Absent when no sandbox is configured — sandbox-backed
   * routes respond 503.
   */
  sandbox?: FactorySandbox;
  /**
   * Root factory storage backend and source of the `appDbConfigured`
   * diagnostic. Absent when the host runs without an application database.
   */
  factoryStorage?: FactoryStorage;
  /** Browser-facing origin (OAuth redirect base), no trailing slash. */
  baseUrl?: string;
  /** Mounted agent controller for webhook → session signal delivery. */
  controller?: MountedMastraCode['controller'];
  /**
   * Shared OAuth state signer created by the factory. One signer per boot, so
   * every integration's OAuth flow signs and verifies with the same secret.
   */
  stateSigner?: StateSigner;
  /** Shared source-control session retirement lifecycle used by integration routes. */
  sessionRetirement?: SessionRetirementCoordinator;
  /** Work-items domain slice — deleting a session strips the refs work items hold on it. */
  workItems?: Pick<WorkItemsStorage, 'clearSessionReferences' | 'hasRunBindingForSession'>;
  /** Persistence handles pre-scoped to this integration's stable id. */
  storage: {
    generic: IntegrationStorageHandle;
    sourceControl: SourceControlStorageHandle;
    /**
     * The factory's source-control-owning integration's storage handle
     * (today: GitHub when registered; the handle carries its own
     * `integrationId`). Channel integrations use it to make sessions
     * repo-backed without the entry hand-wiring a source-control slice.
     * Absent when no source-control owner is registered.
     */
    sourceControlOwner?: SourceControlStorageHandle;
    /** Every registered source-control partition, for project-aware provider selection. */
    sourceControls: readonly SourceControlStorageHandle[];
    /** Factory projects domain — e.g. resolving a project's default model. */
    projects: FactoryProjectsStorage;
    /**
     * Observational-memory settings domain, so a session an integration starts
     * adopts the same memory configuration the web kickoff applies.
     */
    memorySettings: MemorySettingsStorage;
    /**
     * Per-user default model. A channel integration reads the linked sender's
     * default to start a session on the model that user chose rather than the
     * factory's shared default.
     */
    modelDefaults: ModelDefaultsStorage;
    /** Cross-integration intake selection (which sources are synced). */
    intake: IntakeStorage;
    /**
     * Reverse index from a chat-platform sender to a Mastra tenant. Channel
     * integrations resolve an inbound sender through this to run under the
     * right user's credentials.
     */
    channelIdentity: ChannelIdentityStorage;
    /** Tenant model credentials, so a channel can transcribe a voice clip with the sender's STT key. */
    modelCredentials: ModelCredentialsStorage;
    /** Per-user and per-Factory speech-to-text model choice (Settings → Models → Voice input). */
    voiceSettings: VoiceSettingsStorage;
  };
  /**
   * Factory runtime available when the work-item domain is ready.
   * Integrations attach their own provider event rules to their ingress
   * surfaces instead of relying on provider-specific services in the host.
   */
  runtime?: {
    /** Operator-maintained provenance label stamped on audit rows. */
    configVersion: string;
    workItems: WorkItemsStorage;
    /**
     * Installed boards, so integrations read phase semantics instead of matching names. The
     * per-project source serves each project its stored boards.
     */
    boards: BoardRegistry | ProjectBoardSource;
    /**
     * Every project's provider-backed cards, kept in memory between background
     * sweeps so a sweep with nothing to change reads nothing from storage.
     * Absent where no sweep runs (route contexts, tests).
     */
    keptCards?: CardSource;
    /**
     * Which items intake turned away (Not routed), so a label or assignee change to one runs intake
     * again. Absent where the boards domain isn't available.
     */
    notRouted?: NotRoutedLookup;
    /**
     * Adds a phase and an intake route to a project's stored boards, for an integration setting a
     * project up. Absent where the boards domain isn't available.
     */
    boardSetup?: IntegrationBoardSetup;
  };
  /** System hooks integrations may invoke. */
  hooks?: IntegrationHooks;
}

/**
 * One adapter entry in a {@link FactoryChannelsConfig} adapter map.
 *
 * Core's adapter-map entry is `ChannelAdapterConfig | Adapter<any, any>`, and
 * `ChannelAdapterConfig` is itself a union — so this MUST be a type alias, not
 * an interface extends (illegal on unions). Factory's contract deliberately
 * EXCLUDES the bare-`Adapter` shorthand core accepts: entries use the config
 * form so future per-platform extras (e.g. a `resolveWorkspaceId`, connect
 * handlers) have a home. Today the alias adds no fields; it is the stable
 * extension point.
 */
export type FactoryChannelAdapterEntry = ChannelAdapterConfig;

/**
 * The channels contribution a {@link FactoryIntegration} returns from
 * `channels()`. A config object, not a built instance — the factory constructs
 * the `AgentControllerChannels` at the attach site.
 *
 * The adapter-map key is the platform identity (`'slack'`, `'discord'`, …).
 * One integration = one platform = one entry is the norm: the map shape is
 * inherited from core (one `AgentControllerChannels` instance drives multiple
 * adapters) and is where cross-integration merging will happen later — it is
 * NOT an invitation for a single integration to bundle multiple platforms.
 * Note the top-level `handlers` and resolvers are shared across all adapters
 * in the map. Entries use the config form; the bare-`Adapter` shorthand core
 * accepts is deliberately excluded (see {@link FactoryChannelAdapterEntry}).
 */
export interface FactoryChannelsConfig extends Omit<AgentControllerChannelsConfig, 'adapters'> {
  adapters: Record<string, FactoryChannelAdapterEntry>;
}

/**
 * A pluggable web integration. Implementations own their credentials
 * (validated at construction), their API surface, and their HTTP routes.
 */
export interface FactoryIntegration {
  /** Stable identifier: `'github'`, `'linear'`, custom ids for third parties. */
  readonly id: string;
  /** Issue-oriented capability consumed by Intake. */
  readonly intake?: Intake;
  /**
   * Further intake settings this integration owns under their own ids (e.g. GitHub's `dependabot`),
   * so the intake config API and UI accept and list sources for them.
   */
  readonly additionalIntakes?: ReadonlyArray<{ id: string; intake: Pick<Intake, 'listSources' | 'listItems'> }>;
  /** Repository, installation, and pull-request capability. */
  readonly versionControl?: VersionControl;
  /** Reads one item by URL from a source linked to a project, for the intake tester. */
  readonly intakeLookup?: IntakeItemLookup;
  /** Whether at least one account is connected, for the dev-server startup summary. */
  hasActiveConnections?(): Promise<boolean>;
  /**
   * Bind the integration's generic persistence handle. Called once by the
   * factory during `prepare()` (before routes/tools/workers are collected),
   * so instance methods that run outside an `IntegrationContext` — per-request
   * agent tools, intake capability calls — reach storage without a service
   * locator. Mirrors `sourceControl.initialize`.
   */
  initialize?(args: {
    storage: IntegrationStorageHandle;
    projects: FactoryProjectsStorage;
    auth: RouteAuth;
    /** Cross-integration intake selection/binding domain, for per-request authorization. */
    intake: IntakeStorage;
    sourceControl?: SourceControlStorageHandle;
    /** The controller's chat channels, once it has mounted. */
    channels?: () => AgentChannels | null | undefined;
  }): void;
  /**
   * The integration's full HTTP surface (status, OAuth, webhooks, feature
   * routes), as Mastra `apiRoutes`. Called once at boot; the factory folds
   * the result into the server's route table.
   */
  routes(ctx: IntegrationContext): ApiRoute[];
  /**
   * Org-scoped agent tools resolved per request (e.g. Linear's issue tools).
   * Optional capability; the factory merges results into the SDK's async
   * `extraTools` provider.
   */
  agentTools?(args: { requestContext: RequestContext }): Promise<IntegrationTools>;
  /**
   * Session-scoped tools (e.g. GitHub's PR subscribe/unsubscribe). Optional
   * capability, resolved synchronously per request.
   */
  sessionTools?(args: { requestContext: RequestContext }): IntegrationTools;
  /**
   * Processors the integration adds to every session run. Input processors
   * run before Factory's own state processors and output processors before
   * the credential stamp, in the order integrations are configured. Each
   * processor decides per run whether it applies.
   */
  processors?: { input?: InputProcessor[]; output?: OutputProcessor[] };
  /**
   * Optional provider-owned observer for successful or failed tool calls.
   * The factory invokes every configured observer independently so one
   * integration cannot prevent another from observing the same tool result.
   */
  postToolObserver?(args: { toolContext: IntegrationPostToolContext; requestContext?: RequestContext }): Promise<void>;
  /**
   * Called before the dispatcher starts a skill run on a work item's session, once the session is
   * up. `thread` writes settings on the run's memory thread, e.g. to link it to a chat thread.
   * Failures are logged; the run starts regardless.
   */
  beforeWorkItemRun?(args: { item: Card; binding: FactoryRunBindingRecord; thread: WorkItemRunThread }): Promise<void>;
  /** Called when a work item's run ends (done, failed or blocked), before its followers are told. Failures are logged. */
  afterWorkItemRun?(args: FactoryRunEndInput): Promise<void>;
  /**
   * Background workers the integration needs running for its lifecycle
   * (e.g. polling an upstream that doesn't support webhooks). Optional
   * capability: called once at boot for READY integrations only; the factory
   * folds the returned workers into the server Mastra's `workers` option, so
   * they are merged with the built-in workers and started with them
   * (`startWorkers()`). Worker names must be unique across integrations —
   * duplicates fail the `new Mastra(...)` construction loudly.
   */
  workers?(ctx: IntegrationContext): MastraWorker[];
  /**
   * Reconciles one Factory project's intake sources now: refreshes the cards
   * the integration already filed there, then files what the project's sources
   * show that has no card yet. Behind the board's Refresh action, for anything
   * an event lost. Runs with the context `workers()` was given, so it resolves
   * to null until then, and when the project isn't the org's.
   */
  refreshIntake?(scope: IntakeRefreshScope): Promise<IntakeRefreshSummary | null>;
  /**
   * Chat-platform channels this integration contributes (Slack, Discord, …).
   * Called once at boot for READY integrations only; the factory constructs an
   * `AgentControllerChannels` from the returned config and attaches it to the
   * mounted agent controller via `setChannels`, so inbound platform messages
   * reach the same agents the web UI drives.
   *
   * An integration providing this slot also declares a dependency on the
   * `channel-identity` domain, which the factory folds into its readiness
   * gate — so an integration whose reverse index isn't migrated yet reports
   * not-ready and its channels never attach, rather than dispatching runs it
   * can't resolve a tenant for.
   *
   * Only one integration may provide channels; the factory fails loud at boot
   * on a second, because `setChannels` replaces rather than merges and the
   * loser would silently never receive a message.
   */
  channels?(ctx: IntegrationContext): FactoryChannelsConfig;
  /**
   * Non-secret config snapshot (booleans + names only, never values). The
   * factory merges it into system diagnostics/startup logs.
   */
  diagnostics(): Record<string, unknown>;
  /**
   * Optional best-effort destination for locally persisted audit events.
   * Audit export remains independent of the configured web auth adapter.
   */
  audit?(args: { event: AuditEventRow }): Promise<void>;
  /**
   * True when the integration signs OAuth `state` and therefore needs a
   * replica-stable signer. The factory fails loud at boot when a registered
   * integration requires stability but only a per-process random secret is
   * available (see `./state-signing.ts`).
   */
  readonly requiresStableStateSigner?: boolean;
}
