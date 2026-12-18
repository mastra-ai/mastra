import { existsSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
/**
 * `MastraFactory` — the single entry point to the whole Mastra Software Factory.
 *
 * The consumer's deploy entry constructs deployment-specific config instances
 * (auth adapter, pubsub) and passes them here explicitly. The only provider
 * defaults constructed here are Platform GitHub, GitLab, Jira, incident.io, and
 * Linear integrations when Platform credentials exist and the caller did not
 * provide those integrations.
 *
 * `prepare()` resolves feature readiness, threads every dependency explicitly,
 * assembles the web routes/middleware, and returns the constructor args for
 * `new Mastra(...)`. The literal `export const mastra = new Mastra(...)` must
 * stay in the entry file — the deployer's `checkConfigExport` Babel plugin
 * only marks the config valid when it finds that literal in the entry AST —
 * so the factory produces args instead of the instance. `finalize()` runs the
 * post-construct boot (controller init + workers).
 *
 * Integration readiness is derived from each instance's declared capabilities
 * and the storage domains those capabilities require.
 */

import { CREATE_CHANGE_REQUEST_TOOL, FACTORY_SESSION_TOOLS } from '@internal/factory-contract';
import { MastraAuthStudio } from '@mastra/auth-studio';

import { MastraAuthWorkos } from '@mastra/auth-workos';
import { prepareAgentControllerMount } from '@mastra/code-sdk';
import type { MastraCodeConfig } from '@mastra/code-sdk';
import { getDynamicMemory } from '@mastra/code-sdk/agents/memory';
import type { MemoryEmbedder } from '@mastra/code-sdk/agents/memory';
import { resolveKnowledgeSessionScopes } from '@mastra/code-sdk/knowledge-scope';
import { getGlobalMcpPath } from '@mastra/code-sdk/mcp/config';
import type { BuiltinToolId } from '@mastra/core/agent-controller';
import type { MastraBrowser } from '@mastra/core/browser';
import { AgentControllerChannels } from '@mastra/core/channels';
import { EventEmitterPubSub } from '@mastra/core/events';
import type { PubSub } from '@mastra/core/events';
import { Knowledge } from '@mastra/core/knowledge';
import type { Mastra } from '@mastra/core/mastra';
import { TITLE_PINNED_THREAD_METADATA_KEY } from '@mastra/core/memory';
import { RequestContext } from '@mastra/core/request-context';
import { hasAuthInit, isUserProvider } from '@mastra/core/server';
import type { IMastraAuthProvider } from '@mastra/core/server';
import type { InlineSkill } from '@mastra/core/skills';
import type { FactoryStorage, FactoryStorageOps } from '@mastra/core/storage';
import { readObjective, resolveGoalStore, writeObjective } from '@mastra/core/tools';
import type { MastraEmbeddingModel, MastraEmbeddingOptions, MastraVector } from '@mastra/core/vector';
import type { MastraWorker } from '@mastra/core/worker';
import type { AnyWorkflow } from '@mastra/core/workflows';
import { describeFactorySandbox, isFactorySandbox } from '@mastra/core/workspace';
import type { FactorySandbox, FactorySandboxDescription, WorkspaceSandbox } from '@mastra/core/workspace';
import { factoryAccess } from './access.js';
import {
  buildAuthDisabledRoutes,
  buildAuthRoutes,
  authProviders,
  createFactoryAuthGate,
  createFactoryInteractiveMarker,
  createFactoryRouteAuth,
  getFactoryAuthOrgId,
  getFactoryAuthUserFromContext,
  getFactoryAuthUserId,
  authenticateFactoryBearer,
  factoryAccessSubject,
  isAdminInCurrentOrg,
  withPersonalOrgOwnership,
} from './auth.js';
import type { FactoryAuthUser } from './auth.js';
import { publishBoardChange, subscribeBoardChanges } from './board-changes.js';
import { adoptOpenCards } from './board-engine/adopt-open-cards.js';
import type { AdoptOpenCardsResult } from './board-engine/adopt-open-cards.js';
import type { FactoryBoardEngine, FactoryBoardEngineFactory } from './board-engine/engine.js';
import { createWorkflowBoardEngine } from './board-engine/workflow-engine.js';
import { FACTORY_AGENTS, findUnknownAgentPhases } from './boards/board-agents.js';
import { projectModelPacksOf } from './boards/board-model-packs.js';
import { BoardWriteError, BoardWrites } from './boards/board-writes.js';
import type { BoardWriter } from './boards/board-writes.js';
import { isDefinedBoard } from './boards/define-board.js';
import {
  boardForWorkItem,
  boundChangeRequestNumber,
  createBoardRegistry,
  FACTORY_AGENT_ID,
  isTerminalWorkItem,
  REVIEW_CONTEXT,
} from './boards/index.js';
import type { BoardRegistry, InstalledBoard } from './boards/index.js';
import { createIntegrationBoardSetup } from './boards/integration-board-setup.js';
import type { IntegrationBoardSetup } from './boards/integration-board-setup.js';
import { occupiedPhasesOf, ownReviewBoard, ProjectBoardCache, toBoardSource } from './boards/project-boards.js';
import type { ProjectBoardSource } from './boards/project-boards.js';
import { publishDispatchWake, subscribeDispatchWakes } from './dispatch-wake.js';
import {
  continuationOnItsWay,
  continueRunsParkedOnPlainEngine,
  ENGINE_UPGRADE_CONTINUE,
  UNSENT_GRACE_MS,
} from './engine-upgrade.js';

/** Passes at continuing runs parked before the engine upgrade, a boot's included. */
const PARKED_RUN_PASSES = 5;
import { EnvironmentBuildRunner } from './environment/build-runner.js';
import { ENVIRONMENT_BUILD_WORKFLOW_ID } from './environment/build-workflow.js';
import { announceMove, touchFeed } from './feed-events.js';
import type { FactoryIntegration, IntegrationPostToolContext, IntegrationTools } from './integrations/base.js';
import { reconcileGithubAcceptanceLabels } from './integrations/github/acceptance-labels.js';
import { GithubIntake } from './integrations/github/intake.js';
import { GithubIntegration } from './integrations/github/integration.js';
import {
  SEED_GITHUB_ISSUE_SOURCES_MIGRATION,
  linkedGithubProjectRepositoryIds,
  linkedGithubSlugsByOrg,
} from './integrations/github/issue-intake.js';
import { githubDiscovery } from './integrations/github/issue-reconciler.js';
import { getGithubPatStrict } from './integrations/github/pat.js';
import { resolveFactoryPullRequestParentWorkItemId } from './integrations/github/provenance.js';
import type { FactoryPullRequestProvenanceData } from './integrations/github/provenance.js';
import {
  createGithubReviewStatusReporter,
  reviewStatusAnimationFromEnv,
} from './integrations/github/review-status-reporter.js';
import {
  openPullRequestLister,
  githubRulesOptions,
  isFactoryGithubLogin,
  trustedCollaborator,
} from './integrations/github/rules.js';
import { dismissStaleFactoryReviews } from './integrations/github/stale-reviews.js';
import { GitLabIntegrationBase } from './integrations/gitlab/integration.js';
import { gitlabIntake } from './integrations/gitlab/reconciler.js';
import { ingestLinkedGitLabRepositoryBacklog } from './integrations/gitlab/routes.js';
import { gitlabRules } from './integrations/gitlab/rules.js';
import { DISCOVERY_ID, discoveryWorkflow, DiscoveryWorker } from './integrations/intake-discovery-workflow.js';
import type { DiscoverySource } from './integrations/intake-discovery-workflow.js';
import type { IntakeEvaluator } from './integrations/intake-workflow.js';
import { createIntakeWorkflow, IntakeWorker, INTAKE_WORKFLOW_ID } from './integrations/intake-workflow.js';
import { KeptCards } from './integrations/kept-cards.js';
import {
  buildConnectToolListRoute,
  buildConnectToolsRoute,
  buildPlatformConnectRoutes,
  isPlatformConnectProviderSource,
} from './integrations/platform/connect/routes.js';
import type { ConnectToolsSetupMissing, ConnectToolsSource } from './integrations/platform/connect/routes.js';
import {
  connectToolExclusion,
  platformConnectTools,
  projectConnectTools,
  resolveToolsInTime,
} from './integrations/platform/connect/session-tools.js';
import {
  PLATFORM_CONNECT_EVENT_POLLER_STORAGE_ID,
  PlatformConnectEventPoller,
} from './integrations/platform/foundation/connect-event-poller.js';
import { isPlatformConnectEventSource } from './integrations/platform/foundation/connect-events.js';
import { createPlatformConnectClient } from './integrations/platform/platform-connect.js';
import { postedRunErrorReset, withRunErrorsPostedOnce } from './integrations/posted-run-error.js';
import { runIntegrationHook } from './integrations/run-hook.js';
import { observeSessionMemoryFailurePosts } from './integrations/slack/memory-failure-post.js';
import { integrationDisplayName, logIntegrationSummary } from './integrations/startup-summary.js';
import { createSessionAsRowOwner, prepareSessionRunContext } from './integrations/subscription-session.js';
import { SELECT_VANTA_VULNERABILITIES_MIGRATION, vantaOrgsSyncingWithoutSource } from './integrations/vanta/sync.js';
import { shareLinkedRepositoryChanges } from './linked-repositories-changed.js';
import { createPlatformMcpCallerResolver, createWorkosMcpCallerResolver } from './mcp/caller.js';
import { buildFactoryMcpRoutes, factoryMcpResources, resolveMcpAuthorizationServers } from './mcp/routes.js';
import type { FactoryMcpConfig } from './mcp/routes.js';
import { createMcpTokenVerifier } from './mcp/token.js';
import { resolveFactoryEmbedder } from './memory-embedder.js';
import {
  FactoryMetrics,
  installFactoryMetrics,
  metricsService,
  resolveMetricsConfig,
  startFactoryMetrics,
} from './metrics/index.js';
import type { FactoryMetricsOptions } from './metrics/index.js';
import { instrumentSessionFirstOutput } from './metrics/session.js';
import { migrateFactoryStorage, runFactoryMigrations } from './migrations/index.js';
import type { MigrateFactoryStorageOptions } from './migrations/index.js';
import type { MigrationRunReport } from './migrations/report.js';
import { createBoardRunGuard } from './routes/board-run-guard.js';
import { resolveDeploymentModelProviders } from './routes/config.js';
import {
  createCustomProvidersPrimer,
  primeCustomProvidersForRequestContext,
  registerCustomProvidersSource,
} from './routes/custom-provider-source.js';
import { buildFeedEventsRoutes } from './routes/feed-events.js';
import { intakeRunGuard } from './routes/intake-run-guard.js';
import { ProjectRoutes } from './routes/projects.js';
import { tenantOrgId } from './routes/provider-credentials.js';
import { createRunStopMarker } from './routes/run-stop-marker.js';
import { SandboxEnvRoutes } from './routes/sandbox-envs.js';
import {
  canViewSourceControlSession,
  createReservedNotificationSourceGuard,
  createSessionAccessGuard,
} from './routes/session-access.js';
import { assembleFactoryApiRoutes, buildIntegrationContext } from './routes/surface.js';
import type { FactoryApiRoutesDeps } from './routes/surface.js';
import { TelemetryRoutes } from './routes/telemetry.js';
import {
  createTenantCredentialPrimer,
  primeTenantCredentials,
  registerTenantCredentialResolver,
} from './routes/tenant-credentials.js';
import { buildToolCatalogRoute } from './routes/tool-catalog.js';
import {
  findSessionRunBinding,
  readFactorySessionScope,
  resolveFactorySessionAddress,
  restorePromptCheckoutTrust,
} from './rules/binding-context.js';
import { resolveSessionUiOrigin } from './rules/change-request-facts.js';
import { FactoryDecisionDispatcher } from './rules/dispatcher.js';
import { assertNoRuleOverrides } from './rules/event-rules.js';
import type { FactoryRuleActor } from './rules/index.js';
import { createPhaseGoalEnder } from './rules/phase-goal.js';
import { observeSessionPhaseOutcome } from './rules/phase-outcome-move.js';
import { createFactoryPhaseStateProcessor } from './rules/phase-processor.js';
import type { FactoryPhaseStateProcessor } from './rules/processor.js';
import { reportMemorySettingsUnavailable } from './rules/processor.js';
import { openChangeRequestWith } from './rules/self-review-tool.js';
import { createTerminalStageCleanup } from './rules/terminal-cleanup.js';
import { createFactoryOutcomeTools } from './rules/tools.js';
import { FactoryTransitionService } from './rules/transition-service.js';
import { assertFactoryConfigVersion, DEFAULT_FACTORY_CONFIG_VERSION } from './rules/validation.js';
import { CallbackFactorySandbox } from './sandbox/callback-factory-sandbox.js';
import {
  controllerRunInFlight,
  createContextSandboxStops,
  createTerminalSandboxStops,
} from './sandbox/context-sandboxes.js';
import { isValidGitRef } from './sandbox/git-ref.js';
import { LocalFactorySandbox } from './sandbox/local-factory-sandbox.js';
import { CachedSandboxEnvs } from './sandbox/sandbox-env-cache.js';
import { SessionRetirementCoordinator } from './sandbox/session-retirement.js';
import type { MastraFactorySandboxOption } from './sandbox/session-sandbox.js';
import { peekSessionSandbox } from './sandbox/session-sandbox.js';
import { createPlaintextFactorySecretEncryption } from './secret-encryption.js';
import type { FactorySecretEncryption } from './secret-encryption.js';
import { handleServerError } from './server-error.js';
import { resolveFactoryCredentialTenant, resolveFactoryModelPolicy } from './session/credential-policy.js';
import { environmentSlugs, resolveSessionRepositories } from './session/environment-repositories.js';
import { FactoryEnvironmentStateProcessor } from './session/environment-state-processor.js';
import { createSourceControlSessionLookup } from './session/factory-session.js';
import { observeSessionFirstExec } from './session/first-exec-capture.js';
import { observeSessionFirstMessage } from './session/first-message-capture.js';
import { liveSessionsTouchingTheFeed } from './session/live-sessions.js';
import type { LiveSessions } from './session/live-sessions.js';
import { hasResolvedOrg } from './session/org-seed.js';
import { guardPhaseTools } from './session/phase-tool-guard.js';
import { FactoryReplyCredentialProcessor } from './session/reply-credential-processor.js';
import { migrateSessionResources, privatizeOwnerResourceSessions } from './session/resource-migration.js';
import { resolveRoutedModelDefaults, resolveSessionModelRoute } from './session/routed-model-defaults.js';
import { observeSessionRunEnd, waitForSessionRunAudit } from './session/run-audit.js';
import {
  phaseGrantRefusal,
  phaseToolRefusal,
  recordChangeRequestAuthor,
  recordRunRepositoryChoice,
} from './session/self-review-gate.js';
import { registerSessionHydration } from './session/session-hydration.js';
import { sessionMemoryResourceId, sessionStampCounts } from './session/session-threads.js';
import { createSessionActivityMiddleware, SessionUnloader } from './session/session-unloader.js';
import type { IdleSessionUnloadOptions } from './session/session-unloader.js';
import type { ReviewedChangeRequest } from './session/source-control-tools.js';
import { createSourceControlTools, resolveReviewedChangeRequest } from './session/source-control-tools.js';
import { observeSessionThreadStamp } from './session/thread-session-stamp.js';
import { observeSessionThreadTitle } from './session/thread-title-mirror.js';
import { FactoryWorkItemStateProcessor } from './session/work-item-state-processor.js';
import { shareSessionListChanges } from './session-list-changes.js';
import { assertFactorySkills, findBoardSkillProblems } from './skills/app-skills.js';
import { projectSkillNamesOf } from './skills/catalog.js';
import { createSpaStaticMiddleware, resolveUiDistDir } from './spa-static.js';
import { createStateSigner } from './state-signing.js';
import { observeAgentGitAction } from './storage/domains/audit/agent-audit.js';
import { AuditStorage } from './storage/domains/audit/base.js';
import { AuditDomain } from './storage/domains/audit/domain.js';
import { StoredBoardsStorage } from './storage/domains/boards/base.js';
import type { StoredBoardInput, StoredBoardRecord, StoredBoardScope } from './storage/domains/boards/base.js';
import { ChannelIdentityStorage } from './storage/domains/channel-identity/base.js';
import { ModelCredentialsStorage } from './storage/domains/credentials/base.js';
import { CustomProvidersStorage } from './storage/domains/custom-providers/base.js';
import { IntakeStorage } from './storage/domains/intake/base.js';
import { IntakeDeliveries } from './storage/domains/intake/deliveries.js';
import { requestImport, DiscoveryRequests } from './storage/domains/intake/discovery.js';
import { IntegrationStorage } from './storage/domains/integrations/base.js';
import { MemorySettingsStorage } from './storage/domains/memory-settings/base.js';
import { ModelDefaultsStorage } from './storage/domains/model-defaults/base.js';
import { OpenRunsStorage } from './storage/domains/open-runs/base.js';
import { factoryProjectSettingsUserId, FactoryProjectsStorage } from './storage/domains/projects/base.js';
import { QueueHealthStorage } from './storage/domains/queue-health/base.js';
import { SandboxEnvsStorage } from './storage/domains/sandbox-envs/base.js';
import { SkillOverridesStorage } from './storage/domains/skill-overrides/base.js';
import { SourceControlStorage } from './storage/domains/source-control/base.js';
import { UserProfilesStorage } from './storage/domains/user-profiles/base.js';
import { VoiceSettingsStorage } from './storage/domains/voice-settings/base.js';
import { WorkItemSplitModeError, WorkItemsStorage } from './storage/domains/work-items/base.js';
import type { FactoryRunBindingRecord, Card } from './storage/domains/work-items/base.js';
import {
  createRequestTimingMiddleware,
  bootDiagnosticsEnabled,
  factoryTimingEnabled,
  instrumentAsyncMethods,
  logTiming,
  timedPhase,
} from './timing.js';
import { deliverFactorySessionNotification } from './tools/deliver.js';
import { applyFactoryToolPermissions, createFactoryTools, resolveFactoryToolScope } from './tools/index.js';
import type { FactoryToolDependencies } from './tools/index.js';
import {
  createSessionApprovalNotifier,
  createSessionRunEndReporter,
  createEnvironmentBuildNotifier,
  createStageChangeNotifier,
  createWorkItemRunEndReporter,
} from './tools/reports.js';
import type { FactoryReporting, FactoryRunEndInput } from './tools/reports.js';
import { observeSessionRunReports, reportsTellingOfWaits } from './tools/run-watch.js';
import { createFactorySandboxTools } from './tools/sandbox-tools.js';
import { FactorySessionsStateProcessor } from './tools/sessions-state-processor.js';
import { createUserDirectory, createUserProfileRecorder } from './user-profiles.js';
import { backfillUntilDone } from './work-items/split-backfill.js';
import {
  createWorkspaceFactory,
  FACTORY_PLANS_DIR,
  FactoryWorkspaceRegistry,
  isActiveReviewBinding,
} from './workspace.js';
import type { FactorySandboxStart } from './workspace.js';

type BuildApiRoutesDeps = Pick<FactoryApiRoutesDeps, 'controller' | 'authStorage'>;

/** Constructor args for the `new Mastra(...)` literal in the deploy entry. */
export type MastraArgs = NonNullable<ConstructorParameters<typeof Mastra>[0]>;

/** Tools for every Factory session, or a resolver called per run. */
export type FactoryTools =
  | IntegrationTools
  | ((args: { requestContext: RequestContext }) => IntegrationTools | Promise<IntegrationTools>);

export interface MastraFactoryConfig {
  /**
   * Auth provider instance — `MastraAuthStudio` (`@mastra/auth-studio`),
   * `MastraAuthWorkos` (`@mastra/auth-workos`), `MastraAuthBetterAuth`
   * (`@mastra/auth-better-auth`), or any custom `MastraAuthProvider`. Whatever
   * instance is passed is the active provider; a passed instance is always
   * honored as-is.
   *
   * Omitted → the factory defaults to `MastraAuthStudio`, proxying auth
   * through the shared Mastra platform API. `MastraAuthStudio` resolves its
   * own env (`MASTRA_SHARED_API_URL`, `MASTRA_ORGANIZATION_ID`,
   * `MASTRA_COOKIE_DOMAIN`).
   *
   * Pass `null` to disable auth entirely (open server, local-dev behavior)
   * without falling back to the default.
   */
  auth?: IMastraAuthProvider | null;
  /**
   * REQUIRED. Factory storage backend powering BOTH agent storage (threads,
   * messages, memory, OM — via `getMastraStorage()`) and the app tables
   * (projects/source-control/audit/intake — via the generic ops surface). Pass a
   * `PgFactoryStorage` (`@mastra/pg`) for deployments or a
   * `LibSQLFactoryStorage` (`@mastra/libsql`) for local dev — one backend,
   * one connection, every feature on.
   */
  storage: FactoryStorage;
  /** Scorers for the mounted code agent. None run by default. */
  scorers?: MastraCodeConfig['scorers'];
  /** Disable persistence of rich scorer results. Default: true. */
  disableScoreStorage?: boolean;
  /**
   * Commit co-author identity for Factory agent sessions — the `Co-Authored-By`
   * trailer in the commit guidance every session receives. Unspecified fields
   * use the SDK defaults, so overriding only `name` keeps the default email.
   * Omitted → `{ name: 'mastra-platform[bot]' }`.
   */
  coAuthor?: MastraCodeConfig['coAuthor'];
  /**
   * Experimental. Give the mounted code agent Code Mode: an `execute` tool that runs a program
   * calling the session's tools, each nested call gated by the session's approval rules.
   * Default: false.
   */
  experimentalCodeMode?: boolean;
  /**
   * Vector store instance for recall search — `PgVector` (`@mastra/pg`) on
   * the same database as `storage`. Omitted → the SDK mount's default vector
   * store resolution applies.
   */
  vector?: MastraVector;
  /**
   * Embedder for recall vectors, shared by every agent's memory in this deployment: a
   * `provider/model` string (e.g. `'openai/text-embedding-3-small'`), a Mastra gateway id or an AI
   * SDK embedding model. Requires `vector`. Built once at construction on the operator's key,
   * so a missing provider key throws here. Omitted → local `fastembed.small` (bge-small, 384
   * dimensions) on this host. See "Recall embedder" in the README.
   */
  embedder?: MemoryEmbedder;
  /** Options passed to every embedding call, e.g. provider options or headers. */
  embedderOptions?: MastraEmbeddingOptions;
  /**
   * Host-owned Knowledge runtime. Factory registers this exact instance under its `id` and uses that
   * key for its read surfaces; pass `{ key, instance }` to register it under another key. Omitted,
   * Knowledge stays off.
   */
  knowledge?: Knowledge | { key: string; instance: Knowledge };
  /**
   * The scopes every Knowledge run acts with, like an Agent's `scopes`, such as `['org:acme']`. With an
   * `org:` here, every project's sessions and Knowledge page act with these alone instead of their own
   * `org:` and `project:` scopes, for a Knowledge instance that declares only that org; every org and
   * project on this Factory then shares it. A `resource:` or `thread:` scope throws, since those are
   * each run's own identity, and so does a `project:` beside an `org:`.
   */
  scopes?: string[];
  /**
   * Distributed event bus instance (e.g. `new RedisStreamsPubSub({ url })`).
   * When set, streams/workflows/signals ride it across processes and the
   * controller drops file-based thread locks in favor of pubsub-coordinated
   * leases. Omitted → in-process default.
   */
  pubsub?: PubSub;
  /**
   * Factory health metrics, sent through `mastra.metrics` (off by default: every record counts
   * towards observability usage). Pick groups — `process`, `postgres`, `redis`, `sandbox`,
   * `sessions`, `intake` — or `'all'`. Env overrides: `FACTORY_METRICS` (`all`, `0`, or a list
   * like `sandbox,intake`), `FACTORY_METRICS_INTERVAL_MS`, `FACTORY_METRICS_MAX_PER_MIN`.
   */
  metrics?: FactoryMetricsOptions;
  /**
   * Browser-facing origin used to build integration OAuth/install callback
   * URLs and to derive the auth redirect URI. On the platform the SPA is
   * hosted separately, so this MUST be the public API origin.
   * Default: `http://localhost:4111` (the local Factory server, which also
   * serves the UI).
   */
  publicUrl?: string;
  /**
   * The Factory MCP server at `<publicUrl>/api/mcp`, which lets MCP clients such
   * as Claude and ChatGPT use the Factory tools as the signed-in user. It
   * serves the organization's only Factory project, and accepts only access
   * tokens issued for this URL (RFC 8707 Resource Indicators). It replaces the
   * framework's built-in MCP server, and the old `<publicUrl>/mcp` redirects to it.
   * On by default with Mastra Platform auth; other providers need
   * `authorizationServers` set. Pass `false` to turn it off.
   */
  mcp?: false | FactoryMcpConfig;
  /**
   * Allowed cross-origin SPA origins. The SPA may be served from a separate
   * static host, so credentialed requests must be explicitly allowed.
   */
  allowedOrigins?: string[];
  /**
   * The host's sandbox: a FactorySandbox instance such as
   * `new PlatformFactorySandbox({ ... })`, which owns the session sandbox
   * constructor, the repo template and the schema of environment settings.
   * A bare callback is also accepted and wrapped as a `provider: 'custom'`
   * sandbox with no settings. Omitted with Platform credentials → the factory
   * installs a `LocalFactorySandbox` under `mastra dev` and a
   * `PlatformFactorySandbox` in built deployments. Omitted without Platform
   * credentials → repository sandboxes are disabled.
   */
  sandbox?: MastraFactorySandboxOption;
  /** Browser automation provider for Factory agent sessions. */
  browser?: MastraBrowser;
  /**
   * When a session's sandbox boots: on the agent's first command (`'lazy'`,
   * the default) or as soon as the session's workspace is first resolved
   * (`'eager'`), so the boot overlaps the model's own latency.
   */
  sandboxStart?: FactorySandboxStart;
  /**
   * Unloads agent sessions from server memory once this process no longer needs them: when
   * Factory stops or releases a session's sandbox, and after `idleMs` (default 30 minutes)
   * without activity, checked every `sweepIntervalMs` (default 1 minute). Unloading keeps the
   * thread, its messages, the session row and the sandbox; the session's next message, run or
   * wake loads it again. A session running, waiting on an approval or answer, or open in a
   * browser tab stays loaded. Pass `false` to keep every session loaded until it is deleted.
   */
  idleSessionUnload?: false | IdleSessionUnloadOptions;
  /**
   * Agent controller built-in tools (e.g. `submit_plan`) removed from every
   * Factory session, along with their prompt guidance. Use this when a custom
   * board gates planning with its own phase transition, so the in-session plan
   * approval cannot bypass that gate.
   */
  disableBuiltinTools?: BuiltinToolId[];
  /**
   * Tools offered to every Factory session, such as an MCP server's tools
   * (`await mcpClient.listTools()`) or Mastra Connect's (`tools()` from
   * `@mastra/connect`). Credentials built into these tools are shared by every
   * user of the instance. Pass a function to resolve tools per run instead, for
   * example to use the run's org credentials. A name Factory already gives the
   * session keeps Factory's tool; the configured one is skipped with a warning.
   *
   * Defaults, with Platform credentials and `MASTRA_PROJECT_ID`, to the Mastra
   * Connect tools of every connection attached to the Platform project, minus
   * tools named for deleting or archiving and GitHub or GitLab tools. Pass `{}`
   * to offer none.
   */
  tools?: FactoryTools;
  /** Background Factory dispatcher configuration. */
  dispatcher?: MastraFactoryDispatcherConfig;
  /**
   * Builds the board engine every stage move goes through: a person's move, the chat move tool,
   * card creation, a run start, an agent's move or verdict and tool-result rules. Defaults to
   * `createWorkflowBoardEngine`, which runs each card on a `factory-board` workflow run of its own
   * and records what the card is doing. `createDispatcherBoardEngine`, which keeps no such record,
   * still works but is deprecated.
   */
  boardEngine?: FactoryBoardEngineFactory;
  /**
   * Deployment-stable secret for signing integration OAuth `state` values.
   * Omitted → a per-process random secret, which is fine for single-process
   * local development but rejected for integrations that declare
   * `requiresStableStateSigner`.
   */
  stateSecret?: string;
  /**
   * Encryption boundary for persisted model credentials, custom-provider API
   * keys, integration connections, and integration settings. Strongly
   * recommended whenever auth is enabled — omitting it falls back to explicit
   * plaintext compatibility with a boot-time warning.
   */
  secretEncryption?: FactorySecretEncryption;
  /**
   * Model providers that authenticate with the server process's own
   * credentials instead of per-account credentials. With auth enabled, these
   * providers are only usable when listed here; the stored-key flow is never
   * offered for them. Supported: `'amazon-bedrock'` (AWS credential chain —
   * `AWS_BEARER_TOKEN_BEDROCK` or access keys/profile/role plus `AWS_REGION`)
   * and `'google-vertex'` (Application Default Credentials plus
   * `GOOGLE_VERTEX_PROJECT` and `GOOGLE_VERTEX_LOCATION`). Every signed-in
   * account can then run these models on the deployment's
   * credentials. Default: none.
   */
  deploymentModelProviders?: readonly string[];
  /**
   * Registered capability providers. The factory registers the pieces each
   * `FactoryIntegration` instance provides — HTTP routes, storage domains,
   * agent/session tools, intake, source control, and diagnostics — into the
   * system. When Platform credentials are configured, missing `github`,
   * `gitlab`, and `linear` integrations default to their Platform-backed
   * implementations. Missing `jira` and `incidentio` integrations also default
   * to their Platform-backed implementations, which discover visible `jira` and
   * `incident-io` connections at runtime.
   */
  integrations?: FactoryIntegration[];
  /**
   * Operator-maintained provenance label stamped on transition audit rows,
   * deferred decisions, and session kickoff headers so a row can be traced
   * back to the deployment that produced it. Nothing branches on it.
   * Default: `factory-config-v1`.
   */
  configVersion?: string;
  /**
   * Boards stored in every project once, next to the boards each project stored.
   *
   * @deprecated Write board definitions into projects with `factory.upsertBoard()`, or manage them
   * through the boards API (`/web/factory/projects/:id/boards`,
   * README "Stored boards"); removal is tracked in mastra-ai/mastra#28920. Boards passed here still
   * work: each project stores them once and is served from its rows, with the code behaviour they declare.
   */
  boards?: readonly InstalledBoard[];
  /**
   * App skills written in code with `createSkill()` from `@mastra/core/skills`.
   * Every Factory session can load them, and a board phase runs one through
   * `runner.skill`. A skill here wins over a `factory-skills/` folder skill or
   * a bundled skill of the same name. Names must be unique.
   */
  skills?: readonly InlineSkill[];
  /**
   * @deprecated Ignored, and removed in a future release. Every project gets Factory's Work board
   * when it has no boards yet; one that has any keeps what it has. To run your own Work board,
   * store it under the `work` key with `factory.upsertBoard(board, { projects: 'all' })`.
   */
  includeDefaultBoards?: boolean;

  /**
   * Stores new runs of Factory's own workflows (the board engine's `factory-board` workflow and the
   * environment build workflow) in workflow storage version 2, a run header plus per-step entries,
   * so each write sends only what changed. Runs already stored keep the version they started on.
   * Needs a storage adapter that supports it (`@mastra/pg`, `@mastra/libsql`). Default: `false`.
   *
   * @experimental
   */
  experimentalWorkflowStorageV2?: boolean;

  /**
   * Platform-specific overrides.
   */
  platform?: {
    /** Identifies Factory's own GitHub App writes so their webhook deliveries do not retrigger triage. */
    githubAppSlug?: string;
    /**
     * Overrides for the `PlatformGithubIntegration` the factory installs itself
     * when Platform credentials are present; these options are forwarded to its
     * constructor. An explicit integration with id `github` in `integrations`
     * takes precedence and makes this key a no-op, so the two are not meant to
     * be used together.
     */
    github?: {
      /**
       * GitHub App slug used to recognize Factory's own webhook writes. Falls
       * back to `githubAppSlug` when omitted.
       */
      slug?: string;
    };
  };
}

export type { MastraFactorySandboxConfig, MastraFactorySandboxOption } from './sandbox/session-sandbox.js';
export type { FactorySandboxStart } from './workspace.js';

/**
 * Per-process cap on concurrent background Factory dispatches. Omitted means
 * the dispatcher default; this is a local replica budget, not a global queue
 * limit shared across deployments.
 */
export interface MastraFactoryDispatcherConfig {
  /** Automated agent runs one server process holds at once. Defaults to 10; runs past it wait in the run queue. */
  maxInFlight?: number;
  /**
   * Run slots one server process keeps for a person's reply on a card's GitHub
   * pull request or issue, on top of `maxInFlight`, so the reply wakes its
   * session without waiting behind automated runs. Defaults to 2; `0` keeps no
   * reserve, though replies are still claimed ahead of automated runs.
   */
  maxInteractiveInFlight?: number;
}

const CONTROLLER_ID = 'code';
/** How often each process looks for cards whose automation is past its deadline. */
const SWEEP_INTERVAL_MS = 60_000;
/** How long shutdown waits for a sweep going to finish. */
const SWEEP_DRAIN_MS = 10_000;
/** How often an engine that adopts cards walks every open card again, past the walk at boot. */
const ADOPTION_INTERVAL_MS = 5 * 60_000;

/**
 * Providers whose sandbox a session's agent may recreate itself. Each needs
 * its `destroy()` to leave the instance able to start a fresh VM, proven
 * against the real provider.
 */
const SELF_RECREATE_SANDBOX_PROVIDERS: ReadonlySet<string> = new Set(['platform']);
/** The Factory tools only sandboxes a session can recreate offer. */
const SANDBOX_TOOLS: ReadonlySet<string> = new Set(['restart_sandbox', 'factory_sandbox_port_url']);

/** Why a wake couldn't be run as its Factory session's owner. */
const WAKE_OWNER_UNRESOLVED = {
  'session-not-found': 'no Factory session row names its owner',
  'organization-unresolved': "its owner's organization is unresolved",
  'organization-mismatch': "its owner's organization doesn't match",
} as const;

function hasPlatformCredentials(): boolean {
  // MASTRA_PLATFORM_ACCESS_TOKEN is the credential Mastra Platform injects
  // into deployed projects; MASTRA_PLATFORM_SECRET_KEY is the org secret key
  // written by project scaffolding. Either enables the platform integrations.
  return Boolean(process.env.MASTRA_PLATFORM_ACCESS_TOKEN?.trim() || process.env.MASTRA_PLATFORM_SECRET_KEY?.trim());
}

/**
 * The sandbox the factory installs when the host passes none and Platform
 * credentials are present: a local sandbox under `mastra dev` (or
 * NODE_ENV=development), so development never boots remote machines, and
 * a Platform sandbox in built deployments. Without credentials, sandboxes
 * stay disabled.
 */
async function platformDefaultSandbox(): Promise<FactorySandbox | undefined> {
  if (!hasPlatformCredentials()) return undefined;
  if (process.env.MASTRA_DEV === 'true' || process.env.NODE_ENV === 'development') {
    return new LocalFactorySandbox();
  }
  const missing = ['MASTRA_PROJECT_ID', 'MASTRA_ENVIRONMENT_ID'].filter(key => !process.env[key]?.trim());
  if (missing.length > 0) {
    console.warn(
      `MastraFactory: Platform credentials are set but ${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} missing, so no Platform sandbox was installed and repository sandboxes are disabled.`,
    );
    return undefined;
  }
  const { PlatformFactorySandbox } = await import('@mastra/platform-workspace');
  return new PlatformFactorySandbox();
}

/**
 * The Platform project whose Mastra Connect connections this Factory uses, or
 * the one piece of setup that's missing. Independent of the `tools` option:
 * Settings › Tools lists the project's connections either way.
 */
function platformConnectSetup(): { projectId: string } | { missing: ConnectToolsSetupMissing } {
  if (!hasPlatformCredentials()) return { missing: 'no_credentials' };
  const projectId = process.env.MASTRA_PROJECT_ID?.trim();
  return projectId ? { projectId } : { missing: 'no_project_id' };
}

/**
 * Boot only reports on storage migrations: it never applies them or holds boot for them, and a
 * failed report is logged, not thrown. A host runs `factory.migrate()` to apply them.
 */
async function reportPendingMigrations(storage: FactoryStorage): Promise<void> {
  try {
    const report = await migrateFactoryStorage({ storage, mode: 'status' });
    if (report.outcome === 'notInspectable') {
      console.warn(`[factory] storage migrations could not be checked: ${report.error}`);
      return;
    }
    const unfinished = report.entries.filter(entry => entry.status !== 'done');
    if (unfinished.length === 0) return;
    console.warn(
      `[factory] storage migrations not finished: ${unfinished.map(entry => `${entry.id} (${entry.status})`).join(', ')}. Run factory.migrate() to apply them.`,
    );
  } catch (error) {
    console.warn(
      `[factory] storage migrations could not be checked: ${error instanceof Error ? error.message : error}`,
    );
  }
}

/**
 * Sessions run evented: a run continues after its process stops only when the pubsub hands the
 * step that process held to another one.
 */
function warnUnlessRunsSurviveRestart(pubsub: PubSub): void {
  if (pubsub.redeliversUnacked) return;
  const singleProcess = pubsub.deliversAcrossProcesses
    ? ''
    : ' It also delivers only within this process, so run a single Factory process.';
  console.warn(
    `[factory] The pubsub (${pubsub.constructor.name}) does not redeliver messages a stopped process never acknowledged, ` +
      `so a session or phase run whose process stops mid-run fails instead of continuing.${singleProcess} ` +
      "Pass a pubsub that redelivers, such as RedisStreamsPubSub from '@mastra/redis-streams'.",
  );
}

function warnIgnoredMcpConfig(): void {
  const mcpPath = getGlobalMcpPath();
  if (!existsSync(mcpPath)) return;
  console.warn(
    `MastraFactory: ${mcpPath} is ignored; Factory sessions don't load mcp.json. Pass MCP tools through the \`tools\` option or attach a Mastra Connect connection to the Platform project.`,
  );
}

/**
 * Default auth provider — `MastraAuthStudio`, which proxies identity to the
 * shared Mastra platform API and resolves its own env (`MASTRA_SHARED_API_URL`,
 * `MASTRA_ORGANIZATION_ID`, ...).
 *
 * The session cookie is **host-only** (`__Host-wos-session` on secure
 * deployments). No parent `Domain` (e.g. `.mastra.cloud`) is derived from
 * `publicUrl`: a parent-scoped session cookie is sent by the browser to every
 * host under that parent, including other tenants' deployments. Callers that
 * really want a domain-scoped cookie pass their own `MastraAuthStudio` (with
 * `cookieDomain`) via `auth:`.
 */
function buildDefaultStudioAuth(): IMastraAuthProvider {
  return new MastraAuthStudio();
}

let warnedIncludeDefaultBoards = false;

function warnIncludeDefaultBoards(): void {
  if (warnedIncludeDefaultBoards) return;
  warnedIncludeDefaultBoards = true;
  console.warn(
    "[Mastra Factory] MastraFactory({ includeDefaultBoards }) is deprecated and ignored: every project gets Factory's Work board when it has no boards yet, and one that has any keeps what it has. To run your own Work board, store it under the 'work' key with factory.upsertBoard(board, { projects: 'all' }).",
  );
}

let warnedDefinedBoards = false;

/** Warns once per process when the app declares boards in code; Factory's own boards never warn. */
function warnDefinedBoards(boards: BoardRegistry): void {
  if (warnedDefinedBoards || ![...boards.values()].some(isDefinedBoard)) return;
  warnedDefinedBoards = true;
  console.warn(
    '[Mastra Factory] MastraFactory({ boards }) and defineBoard() are deprecated: boards live in the database, and each project stores these definitions once. Write board definitions into projects with factory.upsertBoard(), or manage them through the boards API; see the README "Stored boards" section and mastra-ai/mastra#28920.',
  );
}

/**
 * The fleet-era `sandbox` options and what replaced each one. Only the keys
 * the host actually passed are explained, so a host that never used the fleet
 * gets the short message.
 */
const RETIRED_SANDBOX_OPTIONS: Record<string, string> = {
  machine:
    "'machine' becomes the provider instance: one sandbox per session, constructed by the FactorySandbox, instead of one template machine cloned per repository",
  workdir:
    "'workdir' becomes the workingDirectory of the FactorySandboxContext, which every provider passes to its sandbox; when it is absent the provider uses its own default",
  maxSandboxes: "'maxSandboxes' is gone with the sandbox fleet: there is one sandbox per session and no pool to cap",
};

function invalidSandboxOptionMessage(option: unknown): string {
  const lines = [
    `MastraFactory: 'sandbox' must be a FactorySandbox instance or a callback constructing a MastraSandbox from a FactorySandboxContext:`,
    `  sandbox: new PlatformFactorySandbox()`,
    `  sandbox: ctx => new PlatformSandbox({ id: ctx.sessionId, sandboxId: ctx.sandboxId })`,
  ];
  if (typeof option === 'object' && option !== null) {
    const retired = Object.keys(RETIRED_SANDBOX_OPTIONS).filter(key => key in option);
    if (retired.length > 0) {
      lines.push(`The object you passed is the retired alpha sandbox config. Its options map as follows:`);
      for (const key of retired) lines.push(`  ${RETIRED_SANDBOX_OPTIONS[key]}.`);
    }
  }
  return lines.join('\n');
}

export class MastraFactory {
  readonly #config: MastraFactoryConfig;
  /** The normalized sandbox, set by `prepare()`. Undefined until then and when sandboxes are disabled. */
  #sandbox: FactorySandbox | undefined;
  #sandboxDescription: FactorySandboxDescription | undefined;
  /** The code boards (built-in and app boards), served to every project and never stored. */
  readonly #boards: BoardRegistry;
  /** Each project's boards: the code boards plus the boards it stored. Undefined until `prepare()` or when the boards domain is down. */
  #projectBoards: ProjectBoardCache | undefined;
  /** Writes to stored boards for `upsertBoard()`; undefined until `prepare()` or when the boards domain is down. */
  #boardStore:
    | { writes: BoardWrites; boards: ProjectBoardCache; projects: FactoryProjectsStorage; audit: AuditDomain }
    | undefined;
  #boardSetup: IntegrationBoardSetup | undefined;
  readonly #skills: readonly InlineSkill[];
  readonly #configVersion: string;
  /** Recall embedder, built once from `config.embedder`. Undefined → the SDK's local fastembed. */
  readonly #embedder: MastraEmbeddingModel<string> | undefined;
  #prepared: Awaited<ReturnType<typeof prepareAgentControllerMount>> | undefined;
  #dispatcher: FactoryDecisionDispatcher | undefined;
  /** Names this replica on the dispatch-wake topic so it can skip its own echoes. */
  readonly #dispatchWakeOrigin = globalThis.crypto.randomUUID();
  #unsubscribeDispatchWakes: Promise<(() => Promise<void>) | undefined> | undefined;
  #unsubscribeBoardChanges: Promise<(() => Promise<void>) | undefined> | undefined;
  #keptCards: KeptCards | undefined;
  #unsubscribeSandboxEnvChanges: Promise<(() => Promise<void>) | undefined> | undefined;
  #unsubscribeLinkedRepositoryChanges: Promise<() => Promise<void>> | undefined;
  #unsubscribeSessionListChanges: Promise<() => Promise<void>> | undefined;
  #factoryProcessor: FactoryPhaseStateProcessor | undefined;
  #sessionUnloader: SessionUnloader | undefined;
  #channelShutdowns: Array<() => Promise<void>> = [];
  #shutdownPromise: Promise<void> | undefined;
  readonly #metrics: FactoryMetrics;
  #stopMetrics: (() => Promise<void>) | undefined;
  /** Environment builds through the sandbox's `builds`; undefined when the sandbox has none. */
  #environmentBuilds: EnvironmentBuildRunner | undefined;
  /** The board engine's own workflows, registered with Mastra next to Factory's. */
  #boardEngineWorkflows: Readonly<Record<string, AnyWorkflow>> | undefined;
  #boardEngine: FactoryBoardEngine | undefined;
  #stopSweeps: (() => Promise<void>) | undefined;
  /** Puts the open cards no board run holds yet on one; set when the engine can adopt cards. */
  #adoptOpenCards: ((signal: AbortSignal) => Promise<AdoptOpenCardsResult>) | undefined;
  /** Ends runs parked on an approval before Factory ran its agent on the evented engine, and continues them. */
  #continuePlainParkedRuns: (() => Promise<{ continued: number; leftParked: number }>) | undefined;
  #continuePlainParkedRunsRetry: ReturnType<typeof setTimeout> | undefined;
  #stopAdoption: (() => Promise<void>) | undefined;
  /** The background session resource migration; resolves `true` when it moved run bindings. */
  #sessionResourceMigration: Promise<boolean> | undefined;
  #workItemSplitBackfill: { controller: AbortController; promise: Promise<void> } | undefined;
  #prepareStartedAt: number | undefined;
  #integrations: FactoryIntegration[] = [];
  #reviewedChangeRequest: ((requestContext: RequestContext) => Promise<ReviewedChangeRequest | undefined>) | undefined;
  #preparing = false;

  constructor(config: MastraFactoryConfig) {
    if (!config?.storage) {
      throw new Error(
        "MastraFactory: 'storage' is required. Pass a FactoryStorage backend — e.g. " +
          "new PgFactoryStorage({ connectionString }) from '@mastra/pg' for deployments, or " +
          "new LibSQLFactoryStorage({ url }) from '@mastra/libsql' for local dev.",
      );
    }
    // A `resource:` or `thread:` scope, or a `project:` beside an `org:`, is refused by every session; fail here.
    const hostScopes = resolveKnowledgeSessionScopes({ factoryOrgId: 'factory' }, config.scopes);
    if (!hostScopes.resolved) throw new Error(`MastraFactory: 'scopes': ${hostScopes.reason}`);
    if (config.includeDefaultBoards !== undefined) warnIncludeDefaultBoards();
    this.#boards = createBoardRegistry({ boards: config.boards });
    // The dispatcher fails every run such a phase queues (`unsupported_agent`): refuse the board before a card enters it.
    const strays = findUnknownAgentPhases(this.#boards, FACTORY_AGENTS).map(
      ({ boardId, phaseId, agentId }) => `board '${boardId}' phase '${phaseId}' runs on agent '${agentId}'`,
    );
    if (strays.length > 0) {
      throw new Error(`MastraFactory: ${strays.join(', ')}, but Factory runs only '${FACTORY_AGENT_ID}'.`);
    }
    warnDefinedBoards(this.#boards);
    if ('rules' in config) {
      throw new Error(
        "MastraFactory: 'rules' was removed. Set 'configVersion' for the audit label and declare tool-result " +
          'rules on the owning board (`tools`).',
      );
    }
    if (config.platform?.github) assertNoRuleOverrides('MastraFactory platform.github', config.platform.github);
    if ('intake' in config) {
      throw new Error(
        "MastraFactory: 'intake' was removed. Every project files new items by its intake order and intake rules.",
      );
    }
    this.#skills = assertFactorySkills(config.skills);
    if (process.env.FACTORY_INTAKE_EVALUATOR) {
      console.warn(
        '[factory] FACTORY_INTAKE_EVALUATOR is no longer read: every project files new items by its intake order. ' +
          'An item no intake rule takes is Not routed.',
      );
    }
    for (const problem of findBoardSkillProblems(this.#boards, this.#skills)) {
      console.warn(`[factory] ${problem}`);
    }
    this.#configVersion = assertFactoryConfigVersion(config.configVersion ?? DEFAULT_FACTORY_CONFIG_VERSION);
    this.#embedder = resolveFactoryEmbedder(config);
    // Knowledge pages and sessions both read `scopes`, checked above; a copy keeps a caller's later edits out.
    this.#config = { ...config, ...(config.scopes && { scopes: [...config.scopes] }) };
    this.#metrics = new FactoryMetrics(resolveMetricsConfig(config.metrics), metricsService());
    installFactoryMetrics(this.#metrics);
  }

  /**
   * The host sandbox's provider, settings schema (JSON Schema) and
   * capabilities, as the environment route reports them. Undefined before
   * `prepare()` and when sandboxes are disabled.
   */
  get sandboxDescription(): FactorySandboxDescription | undefined {
    if (!this.#sandbox) return undefined;
    this.#sandboxDescription ??= describeFactorySandbox(this.#sandbox);
    return this.#sandboxDescription;
  }

  /**
   * Writes a board definition into projects: each project that has no board under its key gets
   * it, and each one that has it, edited or not, has it replaced at the next revision. Use it to
   * push a board from code into projects, at startup. With `projects: 'all'`, a project that has
   * no boards yet on its first load (one created later, during onboarding) gets it too, before
   * Factory's own boards; Factory adds its default Work only to a project with no boards, so that
   * project gets none. This lasts for the process, so run it at every startup. A Work or app
   * board's key keeps that board's code behaviour,
   * so the definition is checked as an edit is; a new key gets none (no tool, source-closed or
   * event rules). The board is validated as the boards API validates it; a runner may name a skill a
   * project created in Settings › Skills only when `projects` lists the projects, and each listed
   * project must have it, while a board for `'all'` projects may only run the app's skills. A board written
   * here names no model pack and no model (`runner.model`): a phase's model is the project's own, picked
   * in its board editor or through the boards API. Each write is audited as `factory.board.created` or `factory.board.updated` by `system:factory`.
   * Refusals throw a `BoardWriteError` (`invalid_board`, `unknown_agent`, `unknown_model_pack`,
   * `unknown_skill`, `code_behaviour`, `phase_in_use` when cards
   * sit in a phase it removes, `board_in_use` when the key is `review` and the retired Review board
   * still has an open card in the project, `project_not_found`). Projects are written one at a
   * time and the call stops at the first one that refuses: the projects before it keep the board,
   * so fix what was refused and run it again.
   * Available after `prepare()`.
   *
   * @example
   * ```ts
   * const { inserted, updated, unchanged } = await factory.upsertBoard(
   *   {
   *     key: 'bugs',
   *     name: 'Bugs',
   *     phases: [
   *       { key: 'reported', name: 'Reported', kind: 'resting', nextPhases: ['fixing'] },
   *       { key: 'fixing', name: 'Fixing', kind: 'working', runner: { context: 'work' }, nextPhases: ['fixed'] },
   *       { key: 'fixed', name: 'Fixed', kind: 'terminal' },
   *     ],
   *   },
   *   { projects: 'all' },
   * );
   * ```
   */
  async upsertBoard(
    board: StoredBoardInput,
    options: { projects: 'all' | readonly StoredBoardScope[] },
  ): Promise<{ inserted: StoredBoardScope[]; updated: StoredBoardScope[]; unchanged: StoredBoardScope[] }> {
    const store = this.#boardStore;
    if (!store) {
      throw new Error(
        this.#preparing
          ? "MastraFactory.upsertBoard(): the boards storage isn't available, so boards can't be stored."
          : 'MastraFactory.upsertBoard() needs prepare() first.',
      );
    }
    const { writes, boards, projects, audit } = store;
    // Named projects may have created the skills their runners name, so those are checked per project below.
    const input = writes.validate(board, options.projects === 'all' ? undefined : null);
    // Work and app boards are stored per project like any other.
    writes.refuseCodeBoard(input.key, 'edit');
    await projects.ensureReady();
    let scopes: StoredBoardScope[];
    if (options.projects === 'all') {
      // Projects created from now on get it too, before Factory's own boards.
      boards.rememberBoardForAllProjects(input);
      scopes = (await projects.listAll()).map(project => ({ orgId: project.orgId, factoryProjectId: project.id }));
    } else {
      scopes = [...options.projects];
      for (const scope of scopes) {
        if (!(await projects.get({ orgId: scope.orgId, id: scope.factoryProjectId }))) {
          throw new BoardWriteError(404, {
            error: 'project_not_found',
            message: `Project "${scope.factoryProjectId}" does not exist.`,
          });
        }
        writes.validate(input, await boards.projectSkillNames(scope));
      }
    }
    const result: { inserted: StoredBoardScope[]; updated: StoredBoardScope[]; unchanged: StoredBoardScope[] } = {
      inserted: [],
      updated: [],
      unchanged: [],
    };
    for (const scope of scopes) {
      const writer: BoardWriter = {
        id: 'factory',
        audit: async entry => {
          await audit.record({ orgId: scope.orgId, actorId: 'factory', actorType: 'system', ...entry });
        },
      };
      result[await writes.upsert(scope, input, writer)].push(scope);
    }
    return result;
  }

  /**
   * The change request the run behind `requestContext` reviews, for a tool you
   * pass through `tools`. `undefined` unless the run is a Review run bound to a
   * change request; throws when that change request is no longer open.
   *
   * ```typescript
   * const factory = new MastraFactory({
   *   tools: {
   *     publish_test_check: createTool({
   *       id: 'publish_test_check',
   *       inputSchema: z.object({ headSha: z.string(), status: z.enum(['success', 'failure']), summary: z.string() }),
   *       execute: async (input, { requestContext }) => {
   *         const reviewed = await factory.reviewedChangeRequest(requestContext!);
   *         if (!reviewed) throw new Error('Only a Review run can publish a test check.');
   *         return reviewed.publishCommitCheck({ ...input, name: 'Review / tests', title: input.summary });
   *       },
   *     }),
   *   },
   * });
   * ```
   */
  async reviewedChangeRequest(requestContext: RequestContext): Promise<ReviewedChangeRequest | undefined> {
    if (!this.#reviewedChangeRequest) {
      throw new Error('MastraFactory.reviewedChangeRequest() needs prepare() first.');
    }
    return this.#reviewedChangeRequest(requestContext);
  }

  /**
   * Run, or report on, Factory's storage migrations against the configured storage. Touches only
   * that storage: no prepare(), no storage or domain init, no server, dispatcher, or timers, so a
   * host script can call it before or beside a serving fleet.
   */
  migrate(options: Omit<MigrateFactoryStorageOptions, 'storage'> = {}): Promise<MigrationRunReport> {
    return runFactoryMigrations({ ...options, storage: this.#config.storage, boards: this.#boards });
  }

  /**
   * Resolve feature readiness, wire every dependency explicitly, and assemble
   * everything needed to construct the server-owned Mastra. Returns the args
   * for the `new Mastra(...)` literal that must live in the entry file.
   */
  async prepare(): Promise<MastraArgs> {
    // Guard set synchronously (before the first await) so overlapping calls —
    // not just strictly sequential ones — can't double-seed the runtime
    // registry or double-run one-time adapter init.
    if (this.#preparing) throw new Error('MastraFactory.prepare() called twice');
    this.#preparing = true;
    this.#prepareStartedAt = performance.now();
    warnIgnoredMcpConfig();

    const publicOrigin = (this.#config.publicUrl ?? 'http://localhost:4111').replace(/\/+$/, '');
    const allowedOrigins = (this.#config.allowedOrigins ?? []).map(o => o.replace(/\/+$/, '')).filter(Boolean);
    const storage = instrumentAsyncMethods(this.#config.storage, 'storage');
    // Core only refuses storage v2 when a run starts; fail at boot instead of on the first card or build.
    if (this.#config.experimentalWorkflowStorageV2) {
      const workflows = await storage.getMastraStorage().getStore('workflows');
      if (workflows && !workflows.supportsRunJournal()) {
        throw new Error(
          "MastraFactory: 'experimentalWorkflowStorageV2' needs a storage adapter that supports workflow storage v2, " +
            "such as PgFactoryStorage from '@mastra/pg' or LibSQLFactoryStorage from '@mastra/libsql'.",
        );
      }
    }
    const vector = this.#config.vector;
    // Every Memory over these vectors must embed with the same model, or recall would compare
    // vectors from different models.
    const embedding = { embedder: this.#embedder, embedderOptions: this.#config.embedderOptions };
    const pubsub = this.#config.pubsub;
    // One bus for board events: a second fallback instance would leave SSE
    // subscribers and producers on different emitters in single-process runs.
    const eventBus = pubsub ?? new EventEmitterPubSub();
    warnUnlessRunsSurviveRestart(eventBus);
    // Default auth: honor an explicitly-passed provider (including `null` to
    // disable auth) as-is; otherwise fall back to `MastraAuthStudio`
    // (platform-proxied identity). The default derives its cookie domain
    // from `publicUrl` — deploys on `<sub>.mastra.cloud` mint parent-domain
    // cookies without the caller wiring `MASTRA_COOKIE_DOMAIN` explicitly.
    const configuredAuth = this.#config.auth;
    const auth: IMastraAuthProvider | undefined =
      configuredAuth === null ? undefined : (configuredAuth ?? buildDefaultStudioAuth());
    // Secrets would be stored as plaintext for a multi-user deploy; sandbox env writes are refused then.
    const secretsUnencrypted = Boolean(auth) && !this.#config.secretEncryption;
    if (secretsUnencrypted) {
      console.warn(
        "[factory] auth is enabled but 'secretEncryption' is not configured. Persisted model credentials, " +
          'custom-provider API keys, and integration secrets will be stored as plaintext. Provide ' +
          "'secretEncryption' (e.g. via FACTORY_CREDENTIAL_ENCRYPTION_KEY) to encrypt them at rest.",
      );
    }
    const secretEncryption = this.#config.secretEncryption ?? createPlaintextFactorySecretEncryption();
    const deploymentModelProviders = resolveDeploymentModelProviders(this.#config.deploymentModelProviders);
    const mcpConfig = this.#config.mcp;
    const mcpAuthorizationServers =
      mcpConfig === false || mcpConfig?.enabled === false ? [] : resolveMcpAuthorizationServers(auth?.name, mcpConfig);
    // The MCP endpoint authenticates callers itself, so it needs an auth
    // provider and somewhere for clients to get tokens.
    const mcpEnabled = Boolean(auth) && mcpAuthorizationServers.length > 0;
    // One RouteAuth seam per boot, closed over the resolved provider. Every
    // factory route module receives this handle — no service locator.
    // Tokens issued for the MCP endpoint are refused on every other route, and
    // so is any audience-bound token where the provider doesn't check `aud`.
    const authOptions = {
      mcpResources: factoryMcpResources(publicOrigin),
      refuseAudienceBoundTokens: (provider: IMastraAuthProvider) =>
        provider instanceof MastraAuthWorkos || provider instanceof MastraAuthStudio,
      factoryMcp: mcpEnabled,
    };
    // Inside a `CompositeAuth` too: the MCP endpoint resolves WorkOS callers
    // through WorkOS, and honors Platform auth's pinned organization.
    const workosAuth = authProviders(auth).find((p): p is MastraAuthWorkos => p instanceof MastraAuthWorkos);
    const studioAuth = authProviders(auth).find((p): p is MastraAuthStudio => p instanceof MastraAuthStudio);
    const pinnedOrganizationId = studioAuth?.pinnedOrganizationId;
    if (mcpEnabled && !workosAuth && pinnedOrganizationId && !studioAuth?.canListMembers) {
      console.warn(
        '[factory] MCP sign-ins get no access: looking up their role needs MASTRA_PLATFORM_ACCESS_TOKEN or MASTRA_PLATFORM_SECRET_KEY.',
      );
    }
    const routeAuth = createFactoryRouteAuth(auth, authOptions);

    // Explicit integrations win. Platform credentials fill only missing
    // provider slots so callers can override each integration independently.
    const integrations = [...(this.#config.integrations ?? [])];
    const explicitGithub = integrations.some(integration => integration.id === 'github');
    // Whether this boot constructed the GitHub integration on the caller's
    // behalf — `platform.github` is only meaningful in that case.
    let installedPlatformGithub = false;
    if (hasPlatformCredentials()) {
      if (!explicitGithub) {
        // Forward `platform.github` to the integration the factory installs
        // itself. `slug` falls back to the sibling `githubAppSlug` so existing
        // deploys keep working.
        const { PlatformGithubIntegration } = await import('./integrations/platform/github/integration.js');
        integrations.push(
          new PlatformGithubIntegration({
            slug: this.#config.platform?.github?.slug ?? this.#config.platform?.githubAppSlug,
          }),
        );
        installedPlatformGithub = true;
      }
      if (!integrations.some(integration => integration.id === 'incidentio')) {
        const { PlatformIncidentioIntegration } = await import('./integrations/platform/incidentio/integration.js');
        integrations.push(new PlatformIncidentioIntegration());
      }
      if (!integrations.some(integration => integration.id === 'jira')) {
        const { PlatformJiraIntegration } = await import('./integrations/platform/jira/integration.js');
        integrations.push(new PlatformJiraIntegration());
      }
      if (!integrations.some(integration => integration.id === 'gitlab')) {
        const { PlatformGitLabIntegration } = await import('./integrations/platform/gitlab/integration.js');
        integrations.push(new PlatformGitLabIntegration());
      }
      if (!integrations.some(integration => integration.id === 'linear')) {
        const { PlatformLinearIntegration } = await import('./integrations/platform/linear/integration.js');
        integrations.push(new PlatformLinearIntegration());
      }
      if (!integrations.some(integration => integration.id === 'vanta')) {
        const { PlatformVantaIntegration } = await import('./integrations/platform/vanta/integration.js');
        integrations.push(new PlatformVantaIntegration());
      }
      if (!integrations.some(integration => integration.id === 'mastra-alerts')) {
        const { PlatformAlertsIntegration } = await import('./integrations/platform/alerts/integration.js');
        integrations.push(new PlatformAlertsIntegration());
      }
    }
    // Never let the key be a silent no-op: it only applies to the integration
    // the factory installs itself, so warn when it had nothing to apply to.
    if (this.#config.platform?.github && !installedPlatformGithub) {
      console.warn(
        "[factory] 'platform.github' config was provided but the factory installed no GitHub integration of its " +
          'own ' +
          (explicitGithub
            ? "(an explicit integration with id 'github' takes precedence, so these options were ignored)."
            : '(no Platform credentials are configured and no explicit GitHub integration was passed).'),
      );
    }

    // Validate ids up front so a copy-paste duplicate fails loud instead of one
    // instance silently shadowing the other.
    const integrationIds = new Set<string>();
    for (const integration of integrations) {
      if (integrationIds.has(integration.id)) {
        throw new Error(`MastraFactory: duplicate integration id '${integration.id}' in 'integrations'.`);
      }
      integrationIds.add(integration.id);
    }
    this.#integrations = integrations;
    const configVersion = this.#configVersion;

    // FactoryStorage owns every app-table domain and initializes them through
    // the same lifecycle as the backend connection.
    const intakeStorage = storage.registerDomain(new IntakeStorage());
    const auditStorage = storage.registerDomain(new AuditStorage());
    const workItemsStorage = storage.registerDomain(new WorkItemsStorage());
    // The dispatcher sleeps while idle. It wakes itself on this replica's writes
    // that leave claimable work; the bus carries those wakes to other replicas.
    workItemsStorage.onClaimableWork(() => publishDispatchWake(eventBus, this.#dispatchWakeOrigin));
    this.#unsubscribeDispatchWakes = subscribeDispatchWakes(eventBus, this.#dispatchWakeOrigin, () =>
      this.#dispatcher?.wake(),
    ).catch(error => {
      console.warn(
        `[factory] subscribing to dispatcher wakes failed; other replicas' work waits for this replica's own wakes: ${error instanceof Error ? error.message : error}`,
      );
      return undefined;
    });
    workItemsStorage.useTerminalPhasePredicate(item =>
      isTerminalWorkItem(this.#projectBoards?.forProject(item) ?? this.#boards, item),
    );
    const modelCredentialsStorage = storage.registerDomain(new ModelCredentialsStorage(secretEncryption));
    const modelDefaultsStorage = storage.registerDomain(new ModelDefaultsStorage());
    const memorySettingsStorage = storage.registerDomain(new MemorySettingsStorage());
    const storedBoardsStorage = storage.registerDomain(new StoredBoardsStorage());
    const customProvidersStorage = storage.registerDomain(new CustomProvidersStorage(secretEncryption));
    // Reads come from memory until a variable changes; writes are announced to other replicas.
    const sandboxEnvsStorage = new CachedSandboxEnvs(storage.registerDomain(new SandboxEnvsStorage(secretEncryption)), {
      pubsub: eventBus,
      crossProcess: Boolean(pubsub),
    });
    this.#unsubscribeSandboxEnvChanges = sandboxEnvsStorage.subscribe().catch(error => {
      console.warn(
        `[factory] subscribing to sandbox environment variable changes failed; other replicas' edits show up within a minute: ${error instanceof Error ? error.message : error}`,
      );
      return undefined;
    });
    const queueHealthStorage = storage.registerDomain(new QueueHealthStorage());
    // Generic integration storage (connections/subscriptions/settings) — the
    // default persistence surface for integrations without a bespoke domain.
    const integrationStorage = storage.registerDomain(new IntegrationStorage(secretEncryption));
    const factoryProjectsStorage = storage.registerDomain(new FactoryProjectsStorage());
    // Background sweeps read their cards from memory until a board changes;
    // the bus carries this replica's changes to the others.
    const keptCards = new KeptCards({ projects: factoryProjectsStorage, workItems: workItemsStorage });
    this.#keptCards = keptCards;
    const boardChangeOrigin = globalThis.crypto.randomUUID();
    workItemsStorage.onBoardChanged(scope => {
      touchFeed(eventBus, scope);
      keptCards.changed(scope);
      publishBoardChange(eventBus, boardChangeOrigin, scope);
    });
    // Deleting a project leaves its cards behind, so the sweeps hear of it separately.
    factoryProjectsStorage.onDeleted(project => {
      const scope = { orgId: project.orgId, factoryProjectId: project.id };
      keptCards.changed(scope);
      publishBoardChange(eventBus, boardChangeOrigin, scope);
    });
    this.#unsubscribeBoardChanges = subscribeBoardChanges(eventBus, boardChangeOrigin, scope =>
      keptCards.changed(scope),
    ).then(
      unsubscribe => {
        keptCards.trustAnnouncements();
        return unsubscribe;
      },
      error => {
        console.warn(
          `[factory] subscribing to board changes failed; background sweeps read every board from the database: ${error instanceof Error ? error.message : error}`,
        );
        return undefined;
      },
    );
    const sourceControlStorage = storage.registerDomain(new SourceControlStorage());
    // Event polling keeps its repository list in memory; the bus tells the
    // polling replica about links made on another one.
    this.#unsubscribeLinkedRepositoryChanges = shareLinkedRepositoryChanges(eventBus, sourceControlStorage);
    this.#unsubscribeSessionListChanges = shareSessionListChanges(eventBus, {
      sourceControl: sourceControlStorage,
      workItems: workItemsStorage,
    });
    // Reverse index from a platform sender (Slack/Discord/...) to a Mastra
    // tenant, so inbound channel events can resolve the sender's model creds.
    const channelIdentityStorage = storage.registerDomain(new ChannelIdentityStorage());
    const skillOverridesStorage = storage.registerDomain(new SkillOverridesStorage());
    const voiceSettingsStorage = storage.registerDomain(new VoiceSettingsStorage());
    const openRunsStorage = storage.registerDomain(new OpenRunsStorage());
    // Who signed in, so the people behind sessions and events have names even where
    // the auth provider can't look them up.
    const userProfilesStorage = storage.registerDomain(new UserProfilesStorage());
    const userDirectory = createUserDirectory(userProfilesStorage, auth && isUserProvider(auth) ? auth : undefined);
    // Every app-table domain handle the route builders and integrations need,
    // threaded explicitly (no service locator).
    const domains = {
      intake: intakeStorage,
      modelCredentials: modelCredentialsStorage,
      modelDefaults: modelDefaultsStorage,
      memorySettings: memorySettingsStorage,
      customProviders: customProvidersStorage,
      sandboxEnvs: sandboxEnvsStorage,
      projects: factoryProjectsStorage,
      queueHealth: queueHealthStorage,
      workItems: workItemsStorage,
      channelIdentity: channelIdentityStorage,
      skillOverrides: skillOverridesStorage,
      voiceSettings: voiceSettingsStorage,
    };
    const auditDomain = new AuditDomain({
      auth: routeAuth,
      audit: auditStorage,
      projects: factoryProjectsStorage,
      users: userDirectory,
      sinks: integrations,
      agentTenant: requestContext => {
        const user = getFactoryAuthUserFromContext(requestContext);
        return { orgId: getFactoryAuthOrgId(user), userId: getFactoryAuthUserId(user) };
      },
      // Resolved at call time: the lookup is built further down, once the
      // source-control integrations are registered, and agents emit only after
      // prepare() finishes. A source-control domain that failed to start has no
      // rows to read, so events keep the project from session state, as they
      // did before the row was consulted, and are not dropped.
      sessions: {
        getBySessionId: async sessionId =>
          storage.isDomainReady('source-control') ? sourceControlSessions.getBySessionId(sessionId) : null,
      },
    });
    const sandboxOption = this.#config.sandbox;
    let sandboxConfig: FactorySandbox | undefined;
    if (sandboxOption === undefined) {
      sandboxConfig = await platformDefaultSandbox();
    } else if (isFactorySandbox(sandboxOption)) {
      sandboxConfig = sandboxOption;
    } else if (typeof sandboxOption === 'function') {
      sandboxConfig = new CallbackFactorySandbox(sandboxOption);
    } else {
      throw new Error(invalidSandboxOptionMessage(sandboxOption));
    }
    this.#sandbox = sandboxConfig;

    const workspaceRegistry = new FactoryWorkspaceRegistry();

    // One shared OAuth state signer per boot. The deploy entry supplies a
    // replica-stable secret when needed; otherwise local development gets a
    // per-process random signer (`stable: false`).
    const stateSigner = createStateSigner(this.#config.stateSecret);

    // One-time provider initialization with factory-level context (e.g.
    // better-auth builds its default instance on the backend's auth
    // database, WorkOS derives its redirect URI from the public URL).
    // Failures surface here, at prepare() — a misconfigured provider must
    // not boot.
    if (auth && hasAuthInit(auth)) {
      await timedPhase('prepare.auth.init', () =>
        auth.init({ database: storage.authDatabase?.(), publicUrl: publicOrigin, allowedOrigins }),
      );
    }

    // Single init path: backend connection failure is a hard boot error;
    // registered app domains initialize fail-soft inside FactoryStorage.
    await timedPhase('prepare.storage.init', () => storage.init());
    await timedPhase('prepare.migrations.status', () => reportPendingMigrations(storage));
    const workItemsInitError = storage.domainInitError('work-items');
    if (workItemsInitError instanceof WorkItemSplitModeError) throw workItemsInitError;
    for (const domain of storage.domainNames()) {
      const error = storage.domainInitError(domain);
      if (error === undefined) continue;
      console.error(
        `[factory] storage domain "${domain}" failed to initialize; features that use it stay unavailable until it does:`,
        error,
      );
    }

    // Cards on a board of the project's own under `review` are that board's, not the retired Review board's.
    workItemsStorage.useOwnReviewBoard(ownReviewBoard(this.#boards, { stored: storage.isDomainReady('boards') }));
    // Each project's boards are the code boards plus the boards it stored. Load every project
    // before anything reads its boards; without the boards domain the code boards serve directly.
    if (storage.isDomainReady('boards') && storage.isDomainReady('projects')) {
      const projectBoards = new ProjectBoardCache({
        codeRegistry: this.#boards,
        storage: storedBoardsStorage,
        projects: factoryProjectsStorage,
        codeSkills: this.#skills,
        // A phase runs on a pack of the set the project's work-item runs route on, or on a single model.
        projectModelPacks: projectModelPacksOf(factoryProjectsStorage),
        // Runners may also name the skills a project created in Settings › Skills.
        ...(storage.isDomainReady('skill-overrides')
          ? { projectSkills: projectSkillNamesOf(skillOverridesStorage) }
          : {}),
        // A project still using the retired Review board keeps it; work items are read once they're ready.
        ...(storage.isDomainReady('work-items')
          ? {
              reviewBoardInUse: (scope: StoredBoardScope) => workItemsStorage.reviewBoardInUse(scope),
              releaseReviewCards: (ops: FactoryStorageOps, scope: StoredBoardScope) =>
                workItemsStorage.releaseReviewCards(ops, scope, { open: 'move' }),
              occupiedPhases: occupiedPhasesOf(workItemsStorage),
            }
          : {}),
      });
      this.#projectBoards = projectBoards;
      this.#boardStore = {
        writes: new BoardWrites({
          storage: storedBoardsStorage,
          boards: projectBoards,
          workItems: workItemsStorage,
        }),
        boards: projectBoards,
        projects: factoryProjectsStorage,
        audit: auditDomain,
      };
      this.#boardSetup = createIntegrationBoardSetup({
        writes: this.#boardStore.writes,
        boards: projectBoards,
        storage: storedBoardsStorage,
        audit: async (scope, entry) => {
          await auditDomain.record({ orgId: scope.orgId, actorId: 'factory', actorType: 'system', ...entry });
        },
        // Factory's own setup writes are few per project, so the newest page holds any it made.
        audited: async (scope, action, targetId) => {
          const { events } = await auditDomain.list({
            orgId: scope.orgId,
            factoryProjectId: scope.factoryProjectId,
            actions: [action],
            actorId: 'factory',
            limit: 100,
          });
          return events.some(event => event.targets.some(target => target.id === targetId));
        },
      });
      await timedPhase('prepare.boards.preload', () =>
        projectBoards
          .preload()
          .catch(error =>
            console.warn(
              `[factory] loading project boards at startup failed; each project loads on first use: ${error instanceof Error ? error.message : error}`,
            ),
          ),
      );
    }
    const boards: BoardRegistry | ProjectBoardSource = this.#projectBoards ?? this.#boards;

    // Copy the legacy cards still in play before anything reads cards; done and canceled cards
    // follow in the background. A failure fails the boot: serving without open cards would let
    // rules file duplicates.
    if (storage.isDomainReady('work-items') && !workItemsStorage.legacyMode) {
      const projectBoards = this.#projectBoards;
      const projects = projectBoards
        ? new Set((await factoryProjectsStorage.listAll()).map(project => `${project.orgId}\u0000${project.id}`))
        : undefined;
      // A card whose project or board cannot be resolved counts as open, so it is copied now.
      const isTerminal = async (card: Card) => {
        let registry: BoardRegistry = this.#boards;
        if (projectBoards) {
          if (!projects!.has(`${card.orgId}\u0000${card.factoryProjectId}`)) return false;
          try {
            registry = await projectBoards.load(card);
          } catch {
            return false;
          }
        }
        return registry.has(boardForWorkItem(card)) && isTerminalWorkItem(registry, card);
      };
      await timedPhase('prepare.migrate.workItemSplit', () => workItemsStorage.migrateOpenLegacyCards(isTerminal));
    }

    // Triage no longer holds a non-bug in Triage until someone accepts it; it sends it
    // back to Intake. Move the cards the old rule left there, once.
    if (storage.isDomainReady('work-items')) {
      await timedPhase('prepare.workItems.heldTriageCards', () =>
        workItemsStorage
          .returnHeldTriageCards()
          .then(moved => {
            if (moved.length > 0) {
              console.info(`[factory] moved ${moved.length} card(s) held for triage acceptance back to Intake`);
            }
          })
          .catch(error =>
            console.warn(
              `[factory] moving cards held for triage acceptance back to Intake failed: ${error instanceof Error ? error.message : error}`,
            ),
          ),
      );
    }

    // Per-tenant model credentials: once the credentials domain is up, model
    // resolution goes through the caller's own store and the SDK stops
    // mirroring stored API keys into process.env.
    //
    // Only register when a real auth adapter gates callers. In local /
    // auth-disabled mode there is no authenticated tenant, so registering would
    // force every model call through an empty tenant store (fail-closed, no env
    // fallback) and break chat with "Not logged in". Leaving it unregistered
    // lets the SDK fall back to the file-backed AuthStorage (auth.json) — the
    // same store the local /login and Settings pages read and write.
    // Custom providers: DB-backed in both modes (org rows in tenant mode, the
    // sentinel `local` org in no-auth mode). Once registered, model resolution
    // and the gateway catalog never read settings.json custom providers.
    registerCustomProvidersSource({ storage: customProvidersStorage, authEnabled: Boolean(auth) });

    for (const integration of integrations) {
      const integrationSourceControl = integration.versionControl
        ? sourceControlStorage.forIntegration(integration.id)
        : undefined;
      integration.initialize?.({
        storage: integrationStorage.forIntegration(integration.id),
        projects: factoryProjectsStorage,
        auth: routeAuth,
        intake: intakeStorage,
        ...(integrationSourceControl ? { sourceControl: integrationSourceControl } : {}),
        channels: () => this.#prepared?.base.controller.getChannels(),
      });
      if (integration.versionControl && integrationSourceControl) {
        integration.versionControl.initialize({ storage: integrationSourceControl });
      }
    }
    // Keep the legacy GitHub partition readable even when no GitHub
    // integration is registered; existing sessions may outlive a config change.
    const sourceControlIntegrationIds = [
      ...new Set(['github', ...integrations.filter(integration => integration.versionControl).map(({ id }) => id)]),
    ];
    const sourceControlHandles = sourceControlIntegrationIds.map(id => sourceControlStorage.forIntegration(id));
    const sourceControlSessions = createSourceControlSessionLookup(sourceControlHandles);
    const modelPolicyDependencies = {
      projects: factoryProjectsStorage,
      sourceControl: sourceControlSessions,
      workItems: workItemsStorage,
    };
    if (auth) {
      registerTenantCredentialResolver(
        modelCredentialsStorage,
        deploymentModelProviders,
        requestContext => resolveFactoryCredentialTenant(requestContext, modelPolicyDependencies),
        { reusePolicy: true },
      );
    }

    // Every integration uses generic integration storage. Version-control
    // providers additionally require the source-control storage domain. Readiness
    // is derived solely from capability presence, never from provider ids.
    const integrationRegistrations = integrations.map(integration => {
      const requiredDomains = [
        'integrations',
        ...(integration.versionControl ? ['source-control'] : []),
        // Channels resolve an inbound sender to a tenant through the reverse
        // index; without it every message would dispatch tenant-less.
        ...(integration.channels ? ['channel-identity'] : []),
      ];
      return {
        integration,
        ready: requiredDomains.every(domain => storage.isDomainReady(domain)),
        ensureReady: async () => {
          for (const domain of requiredDomains) await storage.ensureDomainReady(domain);
        },
      };
    });
    const intakeReady =
      integrations.some(integration => integration.intake !== undefined) && storage.isDomainReady('intake');
    const factoryReady = storage.isDomainReady('projects') && storage.isDomainReady('work-items');
    const sourceControlReady = storage.isDomainReady('source-control');
    // Issues only become cards from repositories selected in Work Intake; every linked repository brought them in
    // before, so select those once to keep that.
    if (storage.isDomainReady('intake') && sourceControlReady) {
      await intakeStorage
        .addSourcesOnce({
          migration: SEED_GITHUB_ISSUE_SOURCES_MIGRATION,
          integrationId: 'github',
          sourcesByOrg: () => linkedGithubSlugsByOrg(sourceControlStorage.forIntegration('github')),
        })
        .catch(error => {
          console.error(
            '[factory] Failed to select linked GitHub repositories for issue intake; retrying next boot:',
            error,
          );
        });
    }
    if (storage.isDomainReady('intake')) {
      await intakeStorage
        .addSourcesOnce({
          migration: SELECT_VANTA_VULNERABILITIES_MIGRATION,
          integrationId: 'vanta',
          sourcesByOrg: async () => vantaOrgsSyncingWithoutSource(await intakeStorage.listConfigs()),
        })
        .catch(error => {
          console.error(
            '[factory] Failed to select Vanta vulnerabilities for orgs syncing them; retrying next boot:',
            error,
          );
        });
    }
    // Sessions from before shared resources ran under their own id. Move them
    // onto their Factory or owner in the background: it can take minutes on a
    // remote database, and an unmoved session keeps working under its own id
    // meanwhile. Run bindings decide which sessions belong to a Factory, so it
    // waits for work items.
    if (storage.isDomainReady('source-control') && storage.isDomainReady('work-items')) {
      this.#sessionResourceMigration = timedPhase('background.migrate.sessionResources', async () => {
        try {
          const mastraStorage = storage.getMastraStorage();
          const memory = await mastraStorage.getStore('memory');
          if (!memory) return false;
          // The sessions' own Memory, so a moved thread takes its observation vectors along.
          const sessionMemory = getDynamicMemory(mastraStorage, vector, undefined, embedding);
          const report = await migrateSessionResources({
            sessions: sourceControlStorage,
            workItems: workItemsStorage,
            ...(storage.isDomainReady('integrations') ? { integrations: integrationStorage } : {}),
            memory,
            threads: sessionMemory({ requestContext: new RequestContext() }),
          });
          await sessionMemory.settled();
          await privatizeOwnerResourceSessions({ sessions: sourceControlStorage, workItems: workItemsStorage, memory });
          return report.runBindings > 0;
        } catch (error) {
          // Unmoved sessions keep working under their own id; the next start retries.
          console.warn(
            `[factory] session resource migration stopped early: ${error instanceof Error ? error.message : error}`,
          );
          return false;
        }
      });
    }
    if (workItemsStorage.legacyBackfillPending) {
      const controller = new AbortController();
      this.#workItemSplitBackfill = {
        controller,
        promise: timedPhase('background.migrate.workItemSplit', () =>
          backfillUntilDone(
            () => workItemsStorage.backfillLegacyCards({ signal: controller.signal }),
            controller.signal,
          ),
        ),
      };
    }
    const knowledgeEnabled = this.#config.knowledge !== undefined;
    const githubIntegration = integrations.find(integration => integration.id === 'github') as
      | GithubIntegration
      | undefined;
    const gitlabIntegration = integrations.find(
      integration => integration.id === 'gitlab' && integration.intake && integration.versionControl,
    ) as GitLabIntegrationBase | undefined;
    const workItemsReady = storage.isDomainReady('work-items');
    const sessionRetirement =
      sandboxConfig && storage.isDomainReady('source-control')
        ? new SessionRetirementCoordinator({
            invalidateSession: sessionId => workspaceRegistry.invalidateSession(sessionId),
            // Assigned once the controller exists; retirement only runs after boot.
            unloadSession: sessionId => this.#sessionUnloader?.unloadReleased(sessionId),
            sandbox: sandboxConfig,
          })
        : undefined;
    const retireTerminalSessions =
      sessionRetirement && workItemsReady
        ? createTerminalSandboxStops({
            workItems: workItemsStorage,
            sessions: sourceControlSessions,
            retirement: sessionRetirement,
          })
        : undefined;
    // Terminal-stage cleanup: ingest any trailing tool results from the item's
    // bound threads, then revoke the bindings so completed items leave the
    // reconcile walk (the active-binding set otherwise grows forever), and
    // finally release the item's sandboxes. Each step is best-effort — a
    // committed transition never fails on cleanup.
    const terminalCleanup = workItemsReady
      ? createTerminalStageCleanup({
          workItems: workItemsStorage,
          // `factoryProcessor` is assigned below in this scope; the cleanup
          // only runs on transitions long after bootstrap completes.
          reconcileBinding: async (binding): Promise<void> => {
            await factoryProcessor?.reconcileBinding(binding);
          },
          // Abort the live run on a retired seat so the model cannot keep
          // executing unbound (or be resumed later) once its binding is revoked.
          // `this.#prepared` is assigned below; cleanup only runs long after.
          abortSession: async (binding): Promise<void> => {
            const controller = this.#prepared?.base.controller;
            if (!controller) return;
            const session = await controller.getSession(binding.sessionId);
            if (session?.stream.isActive()) session.abort();
          },
          // Session retirement supersedes the older direct sandbox release: it
          // invalidates the session and stops/destroys its sandbox.
          ...(retireTerminalSessions ? { releaseSandboxes: retireTerminalSessions } : {}),
        })
      : undefined;
    // Factory messaging needs the controller and its notifications store, which exist once the mount is up.
    const factoryMessaging = async () => {
      const base = this.#prepared?.base;
      const notifications = await base?.controller.getMastra()?.getStorage()?.getStore('notifications');
      return base && notifications ? { controller: base.controller, notifications, agent: base.codeAgent } : null;
    };
    const factoryReporting = async (): Promise<FactoryReporting | null> => {
      const messaging = await factoryMessaging();
      if (!messaging) return null;
      return {
        notifications: messaging.notifications,
        deliver: (target, notification, options) =>
          deliverFactorySessionNotification({
            controller: messaging.controller,
            sessions: sourceControlSessions,
            runs: workItemsStorage,
            target,
            notification,
            ...options,
          }),
      };
    };
    this.#continuePlainParkedRuns = async () => {
      const messaging = await factoryMessaging();
      if (!messaging) return { continued: 0, leftParked: 0 };
      return continueRunsParkedOnPlainEngine({
        storage: messaging.controller.getMastra()?.getStorage(),
        agent: messaging.agent,
        continueRun: async run => {
          const thread = await messaging.controller.queryThreadById({ threadId: run.threadId });
          const stamp = thread?.metadata?.factorySessionId;
          const result = await deliverFactorySessionNotification({
            controller: messaging.controller,
            sessions: sourceControlSessions,
            runs: workItemsStorage,
            target: { sessionId: typeof stamp === 'string' ? stamp : run.threadId, threadId: run.threadId },
            notification: {
              kind: 'engine-upgrade',
              priority: 'high',
              summary: ENGINE_UPGRADE_CONTINUE,
              payload: { message: ENGINE_UPGRADE_CONTINUE },
              sourceId: run.runId,
              idempotencyKey: `factory-engine-upgrade:${run.runId}`,
            },
          });
          if (result.delivered !== 'skipped') return;
          if (result.reason !== 'duplicate' || !result.notificationId) {
            throw new Error(`its session could not be woken (${result.reason})`);
          }
          // Stored by an earlier attempt: the run ends only once that continuation is sure to be sent.
          const onItsWay = await continuationOnItsWay({
            storage: messaging.controller.getMastra()?.getStorage(),
            threadId: run.threadId,
            id: result.notificationId,
          });
          if (!onItsWay) throw new Error('its continuation, stored moments ago, is not sent yet');
        },
      });
    };
    const integrationsRunEnd = async (input: FactoryRunEndInput) => {
      await Promise.all(
        integrations.map(integration =>
          integration.afterWorkItemRun
            ? runIntegrationHook(integration.id, 'run-end', () => integration.afterWorkItemRun!(input))
            : undefined,
        ),
      );
    };
    const sessionReports = {
      sessions: sourceControlSessions,
      workItems: workItemsStorage,
      reporting: factoryReporting,
      onRunEnd: integrationsRunEnd,
    };
    const reportSessionRunEnd = createSessionRunEndReporter(sessionReports);
    // Repeated attempts of one delivery send one report: identical failures to
    // the same follower are deduplicated.
    // A woken thread under a Factory or user resource names its session with its
    // stamp, or is the session's own thread; an unmigrated thread still runs
    // under its session id as its resource.
    const resolveWakeSession = async ({
      resourceId,
      threadId,
      thread,
    }: {
      resourceId: string;
      threadId: string;
      thread?: { metadata?: Record<string, unknown> } | null;
    }) => {
      const stored =
        thread === undefined ? await this.#prepared?.base.controller.queryThreadById({ threadId }) : thread;
      const stamp = stored?.metadata?.factorySessionId;
      const candidates = [...new Set([typeof stamp === 'string' ? stamp : '', threadId, resourceId])].filter(Boolean);
      for (const sessionId of candidates) {
        const row = await sourceControlSessions.getBySessionId(sessionId);
        // The stamp is client-writable metadata: a session only claims a
        // thread that runs under its own memory resource, or under its own id
        // as the resource from before resources were shared.
        // A stamp (neither the thread's own id nor its legacy resource) only
        // counts where the session's stamps are trusted.
        const viaStamp = sessionId !== threadId && sessionId !== resourceId;
        if (
          row &&
          (!viaStamp || sessionStampCounts(row, resourceId)) &&
          (resourceId === sessionId ||
            resourceId === (await sessionMemoryResourceId(this.#prepared?.base.controller, row, workItemsStorage)))
        ) {
          return { sessionId, row };
        }
      }
      // Unresolved: report on the woken thread, never on a session a stamp merely names.
      return { sessionId: threadId, row: null };
    };
    const failWake = async ({ sessionId, threadId }: { sessionId: string; threadId: string }, reason: string) => {
      const message = `Factory session ${sessionId} can't be woken as its owner: ${reason}.`;
      await reportSessionRunEnd({
        sessionId,
        threadId,
        since: new Date(),
        outcome: { status: 'failed', reason: message, failureCode: 'wake-owner-unresolved' },
      }).catch(error => console.warn('[factory] Unable to report a failed wake.', error));
      throw new Error(message);
    };
    const onTerminalStage = terminalCleanup
      ? (args: {
          orgId: string;
          factoryProjectId: string;
          workItemId: string;
          revision: number;
          actor: FactoryRuleActor;
        }): Promise<void> =>
          terminalCleanup({
            orgId: args.orgId,
            factoryProjectId: args.factoryProjectId,
            workItemId: args.workItemId,
            revision: args.revision,
            // Leave the seat that drove its own terminal transition running; it
            // is already returning from its transition tool call.
            ...(args.actor.type === 'agent' ? { initiatingBindingId: args.actor.bindingId } : {}),
          })
      : retireTerminalSessions;
    // Leaving a context's last phase stops that context's sandbox; coming back resumes it.
    const stopLeftContextSandbox =
      sessionRetirement && workItemsReady
        ? createContextSandboxStops({
            workItems: workItemsStorage,
            boards,
            sessions: sourceControlSessions,
            retirement: sessionRetirement,
            // `this.#prepared` is assigned below; transitions only run long after.
            runInFlight: controllerRunInFlight(async sessionId =>
              this.#prepared?.base.controller.getSession(sessionId),
            ),
          })
        : undefined;
    const transitionService = workItemsReady
      ? new FactoryTransitionService({
          configVersion,
          boards: boards,
          storage: workItemsStorage,
          audit: auditDomain,
          // `this.#dispatcher` is created with the runtime below; before it, no run can be in flight.
          runInFlight: async card => (await this.#dispatcher?.hasRunInFlightOnCard(card)) ?? false,
          ...(onTerminalStage ? { onTerminalStage } : {}),
          ...(stopLeftContextSandbox ? { onContextLeft: stopLeftContextSandbox } : {}),
          onTransitionCommitted: (() => {
            const notifyStageChange = createStageChangeNotifier({
              workItems: workItemsStorage,
              reporting: factoryReporting,
            });
            const endPhaseGoal = createPhaseGoalEnder({
              workItems: workItemsStorage,
              agentFor: async goal =>
                (await this.#prepared?.base.controller.getSession(goal.sessionId))?.machinery.getAgent(),
              store: async () => {
                const store = await resolveGoalStore(this.#prepared?.base.controller.getMastra());
                return store
                  ? {
                      read: threadId => readObjective(store, threadId),
                      write: (threadId, record) => writeObjective(store, threadId, record),
                    }
                  : undefined;
              },
            });
            return async (args: Parameters<typeof notifyStageChange>[0] & Parameters<typeof endPhaseGoal>[0]) => {
              await Promise.all([notifyStageChange(args), endPhaseGoal(args)]);
            };
          })(),
          ...(githubIntegration
            ? {
                onAccepted: (args: { orgId: string; factoryProjectId: string; item: Card }) =>
                  reconcileGithubAcceptanceLabels(
                    githubIntegration,
                    sourceControlStorage.forIntegration(githubIntegration.id),
                    args,
                  ),
              }
            : {}),
        })
      : undefined;
    const workflowStorageVersion = this.#config.experimentalWorkflowStorageV2 ? 2 : 1;
    let boardEngineEra: string | undefined;
    const boardEngine = transitionService
      ? (this.#config.boardEngine ?? createWorkflowBoardEngine)({
          transitionService,
          workItems: workItemsStorage,
          boards,
          workflowStorageVersion,
          audit: auditDomain,
          era: () => boardEngineEra,
          startsQueued: () => this.#dispatcher?.wake(),
          // `this.#dispatcher` is created with the runtime below; before it, no run can be in flight.
          runs: {
            inFlight: async card => (await this.#dispatcher?.hasRunInFlightOnCard(card)) ?? false,
            // A run parked on a person's answer outlives the process only as a suspended run of the code agent.
            parked: async card => {
              const agent = this.#prepared?.base.codeAgent;
              if (!agent) return false;
              const seats = (
                await workItemsStorage.listRunBindings(card.orgId, card.factoryProjectId, card.workItemId)
              ).filter(binding => binding.status === 'active' && binding.role === card.role);
              for (const seat of seats) {
                const { runs } = await agent.listSuspendedRuns({
                  threadId: seat.threadId,
                  resourceId: seat.resourceId,
                });
                if (runs.length > 0) return true;
              }
              return false;
            },
            // A person stops only the runs of sessions they may drive, as the session's Stop does.
            stop: async (card, by) =>
              (await this.#dispatcher?.stopRunsOnCard(
                card,
                by &&
                  (async sessionId => {
                    const session = await sourceControlSessions.getBySessionId(sessionId);
                    return !session || canViewSourceControlSession(session, { orgId: card.orgId, userId: by.userId });
                  }),
              )) ?? false,
          },
        })
      : undefined;
    // An engine that adopts cards keeps records of them; a boot that switches between such an engine
    // and one that keeps none starts a new era, and the records of the one before no longer count.
    if (boardEngine) boardEngineEra = await workItemsStorage.enterBoardEngineEra(boardEngine.adopt !== undefined);
    this.#boardEngineWorkflows = boardEngine?.workflows;
    this.#boardEngine = boardEngine;
    if (boardEngine?.adopt && storage.isDomainReady('projects')) {
      this.#adoptOpenCards = async signal => {
        // A process booted since may have started another era. Every walk takes up the deployment's
        // current one, so replicas booted in different eras stop taking each other's cards on.
        boardEngineEra = (await workItemsStorage.readBoardEngineEra()) ?? boardEngineEra;
        return adoptOpenCards({
          engine: boardEngine,
          projects: factoryProjectsStorage,
          workItems: workItemsStorage,
          boards,
          signal,
        });
      };
    }
    // Set once the API routes mount with the live controller; tools and processors read parked runs through it.
    let liveSessions: LiveSessions | undefined;
    // One set of storage and services behind the Factory tools, shared by agent sessions and the MCP endpoint.
    const factoryToolDeps: FactoryToolDependencies = {
      workItems: workItemsStorage,
      audit: auditStorage,
      boards: boards,
      // Kept without stored boards too, so intake order refuses rather than files where it can't decide.
      ...(this.#projectBoards
        ? {
            intakeRoutes: storedBoardsStorage,
          }
        : {}),
      boardEngine,
      auditRecorder: auditDomain,
      sessions: sourceControlSessions,
      sessionModel: {
        projects: factoryProjectsStorage,
        modelDefaults: modelDefaultsStorage,
        // `this.#prepared` is assigned below; tools only run once the mount is up.
        localAuthStorage: () => this.#prepared?.base.authStorage,
        ...(auth
          ? {
              tenantCatalog: {
                credentials: modelCredentialsStorage,
                customProviders: customProvidersStorage,
                deploymentProviders: deploymentModelProviders,
              },
            }
          : {}),
      },
      messaging: factoryMessaging,
      liveSessions: () => liveSessions,
    };
    // Proactive environment builds exist only when the sandbox can build
    // templates on its own; the workflow is registered on the host's Mastra
    // and the runner reaches the booted instance through the controller.
    this.#environmentBuilds = this.#sandbox?.builds
      ? new EnvironmentBuildRunner(
          {
            sandbox: this.#sandbox,
            projects: factoryProjectsStorage,
            sandboxEnvs: sandboxEnvsStorage,
            sourceControl: githubIntegration?.versionControl
              ? {
                  storage: sourceControlStorage.forIntegration(githubIntegration.id),
                  versionControl: githubIntegration.versionControl,
                }
              : undefined,
            logger: { info: (msg, meta) => console.info(`[Mastra Factory] ${msg}`, meta ?? {}) },
          },
          {
            getMastra: () => this.#prepared?.base.controller.getMastra(),
            storageVersion: workflowStorageVersion,
            // Only sessions whose command was refused for the build hear how it ended.
            notifySession: createEnvironmentBuildNotifier({
              reporting: factoryReporting,
              currentThreadId: async sessionId =>
                (await this.#prepared?.base.controller.getSession(sessionId))?.thread.getId() ?? undefined,
            }),
          },
        )
      : undefined;
    const environmentBuilds = this.#environmentBuilds;
    const projectRoutes = new ProjectRoutes({
      auth: routeAuth,
      ...(this.#projectBoards ? { boards: this.#projectBoards } : {}),
      sandbox: this.#sandbox,
      ...(environmentBuilds ? { environmentBuilds } : {}),
      projects: factoryProjectsStorage,
      sourceControl: sourceControlStorage,
      intake: intakeStorage,
      versionControlIntegrationIds: integrations
        .filter(integration => integration.versionControl)
        .map(integration => integration.id),
      ...(githubIntegration || gitlabIntegration
        ? {
            resolveRepository: async ({ integrationId, orgId, userId, installationId, externalId, slug }) => {
              if (githubIntegration && integrationId === githubIntegration.id) {
                const installation = await githubIntegration.sourceControlStorage.installations.get({
                  orgId,
                  id: installationId,
                });
                if (!installation) return null;
                const selected = await githubIntegration.getInstallationRepo(Number(installation.externalId), slug);
                if (!selected || selected.id.toString() !== externalId || selected.fullName !== slug) return null;
                return githubIntegration.sourceControlStorage.repositories.upsert({
                  orgId,
                  input: {
                    installationId,
                    externalId,
                    slug: selected.fullName,
                    defaultBranch: isValidGitRef(selected.defaultBranch) ? selected.defaultBranch : 'main',
                    providerMetadata: { private: selected.private, owner: selected.owner },
                  },
                });
              }

              if (
                !gitlabIntegration?.intake ||
                !gitlabIntegration.versionControl ||
                integrationId !== gitlabIntegration.id
              )
                return null;
              const handle = sourceControlStorage.forIntegration(gitlabIntegration.id);
              const installation = await handle.installations.get({ orgId, id: installationId });
              if (!installation) return null;
              const sources = await gitlabIntegration.intake.listSources({ orgId, userId });
              const selected = sources.find(
                source =>
                  source.name === slug &&
                  typeof source.metadata?.projectId === 'string' &&
                  source.metadata.projectId === externalId &&
                  source.metadata.connectionId === installation.externalId,
              );
              if (!selected) return null;
              const [repository] = await gitlabIntegration.versionControl.registerRepositories({
                orgId,
                installationId,
                repositories: [
                  {
                    externalId,
                    slug,
                    defaultBranch:
                      typeof selected.metadata?.defaultBranch === 'string' &&
                      isValidGitRef(selected.metadata.defaultBranch)
                        ? selected.metadata.defaultBranch
                        : 'main',
                    metadata: selected.metadata,
                  },
                ],
              });
              return repository ?? null;
            },
          }
        : {}),
      ...((githubIntegration || gitlabIntegration) && intakeReady
        ? {
            persistLink: async (ops, { orgId, integrationId, projectRepository }) => {
              if (
                (integrationId === 'github' && githubIntegration) ||
                (integrationId === 'gitlab' && gitlabIntegration)
              )
                await requestImport(ops, integrationId, orgId, projectRepository);
            },
          }
        : {}),
      ...(sessionRetirement ? { sessionRetirement } : {}),
      ...(workItemsReady ? { workItems: workItemsStorage } : {}),
    });
    // The row follows whoever pays for the request, so its memory model is one their credentials reach.
    const memorySettingsRowKey = async (requestContext: RequestContext, binding: FactoryRunBindingRecord | null) => {
      // A wake lends the session owner even with auth off, but credentials stay process-wide there.
      const policy = auth ? await resolveFactoryModelPolicy(requestContext, modelPolicyDependencies) : undefined;
      if (policy) {
        const orgId = tenantOrgId(policy.tenant);
        return policy.tenant.credentialScope === 'factory' && policy.factoryProjectId
          ? { orgId, userId: factoryProjectSettingsUserId(policy.factoryProjectId) }
          : { orgId, userId: policy.tenant.userId };
      }
      // No tenant pays: the session's Factory row applies.
      const scope = readFactorySessionScope(requestContext);
      const factoryProjectId = binding?.factoryProjectId ?? scope?.factoryProjectId;
      if (!factoryProjectId) return { orgId: 'local', userId: 'local' };
      return {
        orgId: binding?.orgId ?? scope?.factoryOrgId ?? 'local',
        userId: factoryProjectSettingsUserId(factoryProjectId),
      };
    };
    const loadMemorySettings = async ({
      requestContext,
      binding,
    }: {
      requestContext: RequestContext | undefined;
      binding: FactoryRunBindingRecord | null;
    }) => {
      if (!requestContext) return;
      const record = await memorySettingsStorage.get(await memorySettingsRowKey(requestContext, binding));
      // Runs on every processor-list resolution. Rewriting an equal row would change the request
      // context and stop Agent from reusing its workspace and memory resolutions.
      if (!isDeepStrictEqual(requestContext.get('mastra__factoryMemorySettings'), record)) {
        requestContext.set('mastra__factoryMemorySettings', record);
      }
    };
    const routedDefaultsDeps = {
      projects: factoryProjectsStorage,
      sourceControl: sourceControlSessions,
      workItems: workItemsStorage,
      modelDefaults: modelDefaultsStorage,
      boards,
    };
    const resolveRoutedDefaults = (requestContext: RequestContext | undefined) =>
      resolveRoutedModelDefaults(requestContext, routedDefaultsDeps);
    const factoryProcessor = workItemsReady
      ? createFactoryPhaseStateProcessor({
          configVersion,
          storage: workItemsStorage,
          boards: boards,
          // The phase signal links the session so a published review can be traced back to the
          // run that produced it. A person opens that link from a GitHub/GitLab comment, so it needs
          // the UI host (as Slack's session deep-links do): in a separate-SPA deployment the public
          // origin is the API host. Unset or blank (`.env.schema` ships `MASTRACODE_PUBLIC_URL=`)
          // leaves the link out rather than publish an API or localhost origin.
          uiOrigin: resolveSessionUiOrigin(process.env.MASTRACODE_PUBLIC_URL),
          loadMemorySettings,
          defaultThinkingLevel: async requestContext => (await resolveRoutedDefaults(requestContext)).thinkingLevel,
          onBoundThreadRun: () => this.#dispatcher?.noteBoundThreadRun(),
          isThreadRunning: threadId =>
            this.#prepared?.base.controller.listActiveThreadRuns().some(run => run.threadId === threadId) ?? false,
          ...(boardEngine ? { boardEngine } : {}),
          github: githubIntegration
            ? { integration: githubIntegration, sourceControl: sourceControlStorage, integrations: integrationStorage }
            : undefined,
          messageReader: {
            listMessages: async input => {
              const memory = await storage.getMastraStorage().getStore('memory');
              return memory ? memory.listMessages(input) : { messages: [], hasMore: false };
            },
          },
        })
      : undefined;
    const workItemProcessor = workItemsReady
      ? new FactoryWorkItemStateProcessor({ storage: workItemsStorage, boards })
      : undefined;

    // Boot assertion: an active integration that signs OAuth `state` needs a
    // replica-stable signer — a per-process random secret silently breaks the
    // OAuth callback on any replica that didn't sign the state. Fail loud now
    // instead. (The built-ins also assert this inside their readiness gates.)
    for (const { integration } of integrationRegistrations) {
      if (integration.requiresStableStateSigner && !stateSigner.stable) {
        throw new Error(
          `MastraFactory: integration '${integration.id}' signs OAuth state and requires a ` +
            `replica-stable state secret, but none is configured. Set 'stateSecret' on the factory config.`,
        );
      }
    }

    // The SDK needs to know which backend the injected Mastra store uses
    // (its own `instanceof` detection breaks when the dependency graph holds
    // duplicate package copies). Resolve it by walking the FactoryStorage
    // prototype chain by class name — the factory can't import the concrete
    // classes since '@mastra/pg' / '@mastra/libsql' are the user's choice.
    const mastraStorageBackend = (() => {
      for (let proto = Object.getPrototypeOf(storage); proto; proto = Object.getPrototypeOf(proto)) {
        if (proto.constructor?.name === 'PgFactoryStorage') return 'pg' as const;
        if (proto.constructor?.name === 'LibSQLFactoryStorage') return 'libsql' as const;
      }
      return undefined;
    })();

    const integrationInputProcessors = integrations.flatMap(integration => integration.processors?.input ?? []);
    // Integrations contributing tools to agent sessions: org-scoped
    // `agentTools` (resolved per request) + session-scoped `sessionTools`.
    const toolIntegrations = integrationRegistrations.filter(
      ({ integration }) => integration.agentTools || integration.sessionTools,
    );
    const sourceControlToolProviders = integrations.flatMap(integration =>
      integration.versionControl
        ? [
            {
              id: integration.id,
              versionControl: integration.versionControl,
              storage: sourceControlStorage.forIntegration(integration.id),
            },
          ]
        : [],
    );
    const boundReviewChangeRequestId = async (requestContext: RequestContext) => {
      const resolution = await resolveFactorySessionAddress({ requestContext, storage: workItemsStorage });
      if (!resolution) return undefined;
      const binding = resolution.binding ?? (await workItemsStorage.findActiveRunBinding(resolution.address));
      if (binding?.role !== REVIEW_CONTEXT) return undefined;
      const item = await workItemsStorage.get({ orgId: binding.orgId, id: binding.workItemId });
      return item ? boundChangeRequestNumber(await toBoardSource(boards).load(binding), item) : undefined;
    };
    this.#reviewedChangeRequest = requestContext =>
      resolveReviewedChangeRequest({
        requestContext,
        providers: sourceControlToolProviders,
        workItems: workItemsStorage,
        boundChangeRequestId: () => boundReviewChangeRequestId(requestContext),
      });
    const connectSetup = platformConnectSetup();
    const connectToolsSource = this.#config.tools === undefined ? 'default' : 'custom';
    if (connectToolsSource === 'default' && 'missing' in connectSetup && connectSetup.missing === 'no_project_id') {
      console.warn(
        'MastraFactory: Platform credentials are set but MASTRA_PROJECT_ID is missing, so sessions get no Mastra Connect tools.',
      );
    }
    const sessionTools =
      this.#config.tools ?? ('projectId' in connectSetup ? platformConnectTools(connectSetup.projectId) : undefined);
    const configuredTools = this.#config.tools;
    // What Settings › Tools lists: the same tools a session resolves, before Factory's default filters.
    const connectToolsList: ConnectToolsSource | { missing: ConnectToolsSetupMissing } =
      'projectId' in connectSetup
        ? {
            client: createPlatformConnectClient(),
            projectId: connectSetup.projectId,
            toolsSource: connectToolsSource,
            resolveTools:
              configuredTools === undefined
                ? projectConnectTools(connectSetup.projectId)
                : async ({ requestContext }: { requestContext: RequestContext }) =>
                    resolveToolsInTime(
                      Promise.resolve(
                        typeof configuredTools === 'function' ? configuredTools({ requestContext }) : configuredTools,
                      ),
                    ),
          }
        : connectSetup;
    const warnedConfiguredToolClashes = new Set<string>();

    // Build the real production controller (agents, tools, memory, OM, MCP,
    // providers) — the terminal app's, minus modes. Agent state lives in
    // the storage backend's Mastra store alongside the Factory app tables —
    // one shared database for all users, separated by `resourceId` scoping.
    const prepared = await timedPhase('prepare.controllerMount', () =>
      prepareAgentControllerMount({
        controllerId: CONTROLLER_ID,
        // Each agent step is a pubsub message, so on a pubsub that redelivers what a dead
        // process held, another process continues the run.
        agentEngine: 'evented',
        browser: this.#config.browser,
        coAuthor: this.#config.coAuthor ?? { name: 'mastra-platform[bot]' },
        ...(this.#config.disableBuiltinTools?.length ? { disableBuiltinTools: this.#config.disableBuiltinTools } : {}),
        modes: false,
        // User sessions carry no `factoryProjectId` to select this per session.
        plansDir: FACTORY_PLANS_DIR,
        // Subagents are disabled, matching the Mastra Code TUI default.
        subagents: [],
        resolveDefaultThinkingLevel: async ({ requestContext }) =>
          (await resolveRoutedDefaults(requestContext)).thinkingLevel,
        resolveModelRoute: ({ requestContext }) => resolveSessionModelRoute(requestContext, routedDefaultsDeps),
        workspace: createWorkspaceFactory({
          skills: this.#skills,
          ...(storage.isDomainReady('skill-overrides') ? { skillOverrides: skillOverridesStorage } : {}),
          ...(sandboxConfig ? { sandbox: sandboxConfig } : {}),
          ...(this.#config.sandboxStart ? { sandboxStart: this.#config.sandboxStart } : {}),
          sourceControls: integrations.flatMap(integration =>
            integration.versionControl
              ? [
                  {
                    id: integration.id,
                    versionControl: integration.versionControl,
                    storage: sourceControlStorage.forIntegration(integration.id),
                    ...(integration.id === 'github' && githubIntegration ? { github: githubIntegration } : {}),
                  },
                ]
              : [],
          ),
          ...(factoryProjectsStorage ? { projects: factoryProjectsStorage } : {}),
          ...(this.#environmentBuilds
            ? {
                onSandboxCreated: this.#environmentBuilds.onSandboxCreated,
                // Sessions leave setup to the build only when a build can run; otherwise they run it themselves.
                ...(this.#environmentBuilds.canBuild
                  ? { awaitEnvironmentBuild: this.#environmentBuilds.awaitEnvironmentBuild }
                  : {}),
              }
            : {}),
          sandboxEnvs: sandboxEnvsStorage,
          ...(workItemsStorage ? { workItems: workItemsStorage } : {}),
          workspaceRegistry,
        }),
        disableGithubSignals: true,
        // Host mcp.json files never belong to a hosted session; MCP tools come through `tools`.
        disableMcp: true,
        // A wake (notification or peer signal) has no signed-in request, so
        // tenant credential resolution would fail closed. Run it as the Factory
        // session's owner in its org.
        // With auth on, a wake whose owner can't be resolved must not run (it
        // would fail on credentials with no hint why); it fails, and the
        // session's followers get a failed report naming the reason.
        prepareWakeRequestContext: async ({ requestContext, resourceId, threadId }) => {
          if (!storage.isDomainReady('source-control')) {
            if (auth) await failWake({ sessionId: threadId, threadId }, 'session storage is not ready');
            return;
          }
          const { sessionId, row } = await resolveWakeSession({ resourceId, threadId });
          // Only a session that owns the thread's resource may lend its owner;
          // the unresolved fallback id must never be looked up as a session.
          if (!row) {
            if (auth) await failWake({ sessionId, threadId }, WAKE_OWNER_UNRESOLVED['session-not-found']);
            return;
          }
          const prepared = await prepareSessionRunContext(requestContext, sessionId, {
            sessions: sourceControlSessions,
          });
          if (prepared !== 'prepared') {
            if (auth) await failWake({ sessionId, threadId }, WAKE_OWNER_UNRESOLVED[prepared]);
            return;
          }
          await primeCustomProvidersForRequestContext(requestContext);
        },
        // A deferred delivery can land after the session closed, after a
        // restart, or on another replica: nobody here owns it, and the wake
        // would run with no identity at all. Bring the session online as its
        // row's owner first, as a direct message to an offline session does.
        ...(auth
          ? {
              resumeWakeSession: async ({ resourceId, threadId }: { resourceId: string; threadId: string }) => {
                const controller = this.#prepared?.base.controller;
                if (!controller) return failWake({ sessionId: threadId, threadId }, 'the Factory is not started');
                const thread = await controller.queryThreadById({ threadId });
                if (!thread || thread.resourceId !== resourceId) {
                  return failWake({ sessionId: threadId, threadId }, `thread ${threadId} is not the session's`);
                }
                const { sessionId, row } = storage.isDomainReady('source-control')
                  ? await resolveWakeSession({ resourceId, threadId, thread })
                  : { sessionId: threadId, row: null };
                if (!row?.factoryProjectId)
                  return failWake({ sessionId, threadId }, WAKE_OWNER_UNRESOLVED['session-not-found']);
                if (!hasResolvedOrg(row.orgId)) {
                  return failWake({ sessionId, threadId }, WAKE_OWNER_UNRESOLVED['organization-unresolved']);
                }
                if (await controller.getSession(sessionId)) return;
                await createSessionAsRowOwner(controller, {
                  sessionId,
                  ownerResourceId: resourceId,
                  row,
                  tags: {
                    factoryProjectId: row.factoryProjectId,
                    ...(row.projectRepositoryId ? { projectRepositoryId: row.projectRepositoryId } : {}),
                  },
                  threadId,
                });
              },
            }
          : {}),
        // Memory settings live in the factory's `memory-settings` app table (per
        // org/user), so the host machine's TUI settings.json must not seed them.
        disableSettingsOmSeed: true,
        // Factory plan approval is a plain approval; goals are only started by the local TUI.
        planApprovalStartsGoal: false,
        // The SDK resolves this callback before it loads repository AGENTS.md/CLAUDE.md.
        hostInstructions: async ({ requestContext }) => {
          await restorePromptCheckoutTrust({
            requestContext,
            storage: workItemsStorage,
            ...(storage.isDomainReady('source-control') ? { sessions: sourceControlSessions } : {}),
          });
          return undefined;
        },
        // A factory reads the repository it works on and its skill, never the
        // ~/.claude instructions of whoever hosts the process. On the controller
        // rather than per session, so webhook-recreated sessions keep it too.
        // Blank project identity for the same reason: the SDK's defaults seed
        // sessions with the HOST process's own project root / name / branch,
        // which must never reach a hosted session's prompt. Repo-backed
        // sessions get their real workdir pinned by workspace resolution;
        // chat-only sessions legitimately have no project.
        // Factory sessions also start fail-closed on org classification: the
        // unresolved marker is set at birth, a successful org seed clears it,
        // and a resolved `factoryOrgId` always takes precedence — so a failed
        // (best-effort) seed can never leave a session classified as local.
        initialState: {
          skipGlobalInstructions: true,
          factoryOrgUnresolved: true,
          projectPath: '',
          projectName: '',
          gitBranch: '',
        },
        storage: storage.getMastraStorage(),
        ...(this.#config.scorers ? { scorers: this.#config.scorers } : {}),
        disableScoreStorage: this.#config.disableScoreStorage ?? true,
        ...(mastraStorageBackend ? { storageBackend: mastraStorageBackend } : {}),
        // Factory owns Knowledge: without its own config, Knowledge stays off
        // rather than following the host's Mastra Code settings toggle.
        knowledge: this.#config.knowledge ?? false,
        scopes: this.#config.scopes,
        // Like Knowledge, the host's Mastra Code setting must not turn this on for hosted sessions.
        experimentalCodeMode: this.#config.experimentalCodeMode ?? false,
        // The environment signal tells the agent which repositories its
        // sandbox holds and where; the phase and work-item signals, when work
        // items are on, come after it.
        inputProcessors: async ({ requestContext }: { requestContext: RequestContext }) => {
          const environmentProcessor = new FactoryEnvironmentStateProcessor();
          const sessionsProcessor =
            workItemsStorage && storage.isDomainReady('source-control')
              ? [
                  new FactorySessionsStateProcessor({
                    authEnabled: routeAuth.enabled(),
                    sessions: sourceControlSessions,
                    projects: factoryProjectsStorage,
                    workItems: workItemsStorage,
                    boards: boards,
                    isRunning: async sessionId => {
                      const session = await this.#prepared?.base.controller.getSession(sessionId);
                      return session?.stream.isActive() ?? false;
                    },
                    isParked: sessionId => liveSessions?.parked(sessionId) !== undefined,
                    lastActivity: async threadId => {
                      const thread = await this.#prepared?.base.controller.queryThreadById({ threadId });
                      return thread?.updatedAt ? new Date(thread.updatedAt) : null;
                    },
                    notifications: async () => (await factoryMessaging())?.notifications ?? null,
                  }),
                ]
              : [];
          if (factoryProcessor) {
            await factoryProcessor.prepareMemorySettings(requestContext);
            return [
              ...integrationInputProcessors,
              environmentProcessor,
              ...sessionsProcessor,
              factoryProcessor,
              ...(workItemProcessor ? [workItemProcessor] : []),
            ];
          }
          // Without work items there is no run binding, so the caller's row applies.
          try {
            await loadMemorySettings({ requestContext, binding: null });
          } catch (error) {
            reportMemorySettingsUnavailable(requestContext, error instanceof Error ? error.message : String(error));
          }
          return [...integrationInputProcessors, environmentProcessor, ...sessionsProcessor];
        },
        outputProcessors: [
          ...integrations.flatMap(integration => integration.processors?.output ?? []),
          new FactoryReplyCredentialProcessor(),
          postedRunErrorReset,
        ],
        ...(vector ? { vector, ...embedding } : {}),
        extraTools: async ({ requestContext }: { requestContext: RequestContext }) => {
          const tools: IntegrationTools = {};
          const toolOwners = new Map<string, string>();
          let builtinCreate: unknown;
          const mergeTools = (ownerId: string, contributed: IntegrationTools) => {
            for (const [name, tool] of Object.entries(contributed)) {
              const owner = toolOwners.get(name);
              if (owner) {
                throw new Error(
                  `MastraFactory: integration tool '${name}' from '${ownerId}' conflicts with '${owner}'.`,
                );
              }
              toolOwners.set(name, ownerId);
              tools[name] = tool;
            }
          };
          if (storage.isDomainReady('source-control')) {
            mergeTools(
              'source-control',
              await createSourceControlTools({
                requestContext,
                providers: sourceControlToolProviders,
                audit: auditDomain,
                workItems: workItemsStorage,
                intake: intakeStorage,
                ...(workItemsStorage
                  ? {
                      workItem: {
                        phaseToolRefusal: (tool, target) =>
                          phaseToolRefusal({ requestContext, workItems: workItemsStorage, boards, tool, target }),
                        recordRepository: (sourceControl, target) =>
                          recordRunRepositoryChoice({
                            requestContext,
                            workItems: workItemsStorage,
                            intake: intakeStorage,
                            sourceControl,
                            target,
                          }),
                        recordChangeRequestAuthor: target =>
                          recordChangeRequestAuthor({ requestContext, workItems: workItemsStorage, target }),
                        // Only GitHub separates the reviewer's identity from the
                        // App's. A review session signs its verdict with the
                        // configured reviewer PAT (a plain token, never a
                        // Connect/acting-user write) so a separate account — not
                        // the App that authored the pull request — posts the
                        // approval; outside an active review session, or without
                        // a token, the App keeps posting.
                        reviewConnection: async ({ providerId, orgId }) => {
                          if (providerId !== 'github' || !githubIntegration) return undefined;
                          // A lookup that throws aborts the review rather than
                          // re-publish it as the App.
                          const binding = await findSessionRunBinding(requestContext, workItemsStorage);
                          if (!isActiveReviewBinding(binding, orgId)) return undefined;
                          // Strict read: a settings failure rejects rather than
                          // reading as "no PAT configured", so a review is never
                          // published as the App on a credential lookup that
                          // failed. Only a successful read with neither token
                          // falls back to the App.
                          const token = await getGithubPatStrict(
                            () => githubIntegration.integrationStorage,
                            orgId,
                            'reviewer',
                          );
                          return token ? { type: 'oauth', accessToken: token } : undefined;
                        },
                        reviewedChangeRequestId: () => boundReviewChangeRequestId(requestContext),
                      },
                    }
                  : {}),
              }),
            );
            // The built-in create tool checks its own grant; any other tool by that name doesn't.
            builtinCreate = tools[CREATE_CHANGE_REQUEST_TOOL];
          }
          // Outcomes become moves only through the board engine, so no engine means no outcome tool.
          if (workItemsStorage && boardEngine) {
            mergeTools(
              'factory',
              await createFactoryOutcomeTools({
                requestContext,
                storage: workItemsStorage,
                boards: boards,
                // Heals crash-resumed sessions: recovered addresses re-seed
                // projectRepositoryId/baseRef from the source session record.
                // Only offered while the source-control domain is ready — a
                // throwing lookup would abort recovery's catch block and also
                // skip the metadata baseRef fallback.
                ...(storage.isDomainReady('source-control') ? { sessions: sourceControlSessions } : {}),
                // factory_self_review opens the change request it approves the way the session's own tool does.
                ...(tools.source_control_create_change_request
                  ? { openChangeRequest: openChangeRequestWith(tools.source_control_create_change_request) }
                  : {}),
              }),
            );
            if (storage.isDomainReady('source-control')) {
              const scope = await resolveFactoryToolScope({
                requestContext,
                authEnabled: routeAuth.enabled(),
                sessions: sourceControlSessions,
                projects: factoryProjectsStorage,
                workItems: workItemsStorage,
              });
              if (scope) {
                mergeTools(
                  'factory-tools',
                  createFactoryTools({
                    scope,
                    deps: factoryToolDeps,
                  }),
                );
                if (sessionRetirement && sandboxConfig && SELF_RECREATE_SANDBOX_PROVIDERS.has(sandboxConfig.provider)) {
                  mergeTools(
                    'factory-sandbox-tools',
                    createFactorySandboxTools(scope, {
                      sessions: sourceControlSessions,
                      restartSandbox: input => sessionRetirement.restartSessionSandbox(input),
                      resetSandbox: input => sessionRetirement.resetSessionSandbox(input),
                      findSandbox: async ({ sourceControl, orgId, sessionId }) => {
                        const session = await sourceControl.sessions.getBySessionId(sessionId);
                        if (!session || session.orgId !== orgId) return undefined;
                        return peekSessionSandbox(session.id)?.sandbox;
                      },
                      browser: this.#config.browser,
                    }),
                  );
                }
              }
            }
          }
          for (const { integration, ready, ensureReady } of toolIntegrations) {
            if (!ready && ensureReady) {
              try {
                await ensureReady();
              } catch {
                continue;
              }
            }
            if (integration.agentTools) {
              try {
                mergeTools(integration.id, await integration.agentTools({ requestContext }));
              } catch (error) {
                console.warn(
                  `[factory] ${integration.id} tools are unavailable for this run: ${error instanceof Error ? error.message : String(error)}`,
                );
              }
            }
            if (integration.sessionTools) {
              mergeTools(integration.id, integration.sessionTools({ requestContext }));
            }
          }
          if (sessionTools) {
            const contributed =
              typeof sessionTools === 'function' ? await sessionTools({ requestContext }) : sessionTools;
            for (const [name, tool] of Object.entries(contributed)) {
              const owner = toolOwners.get(name);
              if (!owner) {
                tools[name] = tool;
              } else if (!warnedConfiguredToolClashes.has(name)) {
                warnedConfiguredToolClashes.add(name);
                console.warn(
                  `[factory] configured tool '${name}' is not offered to sessions: '${owner}' already provides a tool with that name.`,
                );
              }
            }
          }
          // Every tool, whichever source gave it, is refused outside the phases that grant it.
          const grants = workItemsStorage;
          return grants
            ? guardPhaseTools(
                tools,
                tool => phaseGrantRefusal({ requestContext, workItems: grants, boards, tool }),
                tool =>
                  tool === CREATE_CHANGE_REQUEST_TOOL && builtinCreate !== undefined && tools[tool] === builtinCreate,
              )
            : tools;
        },
        postToolObserver: async (toolContext: IntegrationPostToolContext) => {
          const requestContext = (toolContext.context as { requestContext?: RequestContext } | undefined)
            ?.requestContext;
          if (requestContext) {
            await observeAgentGitAction({
              audit: auditDomain,
              toolContext: { ...toolContext, context: requestContext },
              resolveRepositorySlugs: async sessionId => {
                for (const provider of sourceControlToolProviders) {
                  const session = await provider.storage.sessions.getBySessionId(sessionId);
                  if (!session) continue;
                  return environmentSlugs(
                    await resolveSessionRepositories({ sourceControl: provider.storage, session }),
                  );
                }
                return [];
              },
            });
          }
          await Promise.all(
            integrations.map(async integration => {
              if (!integration.postToolObserver) return;
              try {
                await integration.postToolObserver({ toolContext, requestContext });
              } catch (error) {
                console.warn(`[factory] Integration '${integration.id}' post-tool observer failed:`, error);
              }
            }),
          );
        },
        ...(pubsub ? { pubsub, crossProcessPubSub: true } : {}),
        buildApiRoutes: ({ controller, authStorage }: BuildApiRoutesDeps) => [
          // Public `/auth/*` routes (login/callback/logout/me). Folded in as
          // `apiRoutes` (not plain Hono routes) because the entry can't touch the
          // Hono app the deployer generates. `requiresAuth: false`; the gate
          // skips `/auth/*`. Auth-disabled mode still answers `/auth/me` (404).
          ...(auth ? buildAuthRoutes(auth, { ...authOptions, publicUrl: publicOrigin }) : buildAuthDisabledRoutes()),
          ...(mcpEnabled
            ? buildFactoryMcpRoutes({
                verifyAccessToken: createMcpTokenVerifier({
                  authorizationServers: mcpAuthorizationServers,
                  resources: authOptions.mcpResources,
                  ...(workosAuth
                    ? {
                        resolveCaller: createWorkosMcpCallerResolver(workosAuth.getWorkOS().userManagement, {
                          withOwnership: (userId, orgId, roles) =>
                            withPersonalOrgOwnership(workosAuth, userId, orgId, roles),
                        }),
                      }
                    : studioAuth?.pinnedOrganizationId
                      ? { resolveCaller: createPlatformMcpCallerResolver(studioAuth) }
                      : {}),
                }),
                ...(auth
                  ? {
                      authenticateBearer: async (token: string, request: Request) => {
                        const user = await authenticateFactoryBearer(auth, token, request, authOptions);
                        const userId = getFactoryAuthUserId(user ?? undefined);
                        if (!user || !userId) return null;
                        const orgId = getFactoryAuthOrgId(user);
                        const profile = { name: user.name, email: user.email, avatarUrl: user.avatarUrl };
                        const access = factoryAccess(factoryAccessSubject(user));
                        return { userId, ...(orgId ? { orgId } : {}), profile, access, authUser: user };
                      },
                      api: {
                        isAdmin: (caller: FactoryAuthUser) => isAdminInCurrentOrg(auth, caller),
                      },
                    }
                  : {}),
                publicOrigin,
                authorizationServers: mcpAuthorizationServers,
                ...(pinnedOrganizationId ? { organizationId: pinnedOrganizationId } : {}),
                projects: factoryProjectsStorage,
                sourceControls: sourceControlHandles,
                tools: factoryToolDeps,
              })
            : []),
          ...new TelemetryRoutes({ auth: routeAuth, providerName: auth?.name, publicOrigin, allowedOrigins }).routes(),
          // Custom `/web/*` routes (fs / config / integrations / factory / audit).
          ...assembleFactoryApiRoutes({
            controllerId: CONTROLLER_ID,
            controller,
            liveSessions: (liveSessions = liveSessionsTouchingTheFeed(controller, eventBus, sourceControlSessions)),
            announceMove: (scope, move) => announceMove(eventBus, scope, move),
            auth: routeAuth,
            users: userDirectory,
            authStorage,
            audit: auditDomain,
            publicOrigin,
            stateSigner,
            sandbox: sandboxConfig,
            ...(environmentBuilds
              ? {
                  onRepositoryPush: environmentBuilds.onRepositoryPush,
                  onEnvironmentSaved: environmentBuilds.onEnvironmentSaved,
                }
              : {}),
            sessionRetirement,
            moveThread: async ({ threadId, resourceId }) => {
              // The sessions' own Memory, so a moved thread takes its observation vectors along.
              const sessionMemory = getDynamicMemory(storage.getMastraStorage(), vector, undefined, embedding);
              await sessionMemory({ requestContext: new RequestContext() }).updateThreadResourceId({
                threadId,
                resourceId,
              });
              await sessionMemory.settled();
            },
            renameThread: async ({ threadId, title }) => {
              const sessionMemory = getDynamicMemory(storage.getMastraStorage(), vector, undefined, embedding);
              await sessionMemory({ requestContext: new RequestContext() }).updateThread({
                id: threadId,
                title,
                metadata: { [TITLE_PINNED_THREAD_METADATA_KEY]: true },
              });
            },
            factoryStorage: storage,
            integrationStorage,
            sourceControlStorage,
            domains,
            integrations: integrationRegistrations,
            intakeReady,
            ...(githubIntegration && sourceControlReady
              ? {
                  persistIntakeSelection: async (ops, { orgId, integrationId, sourceIds }) => {
                    if (integrationId !== 'github') return;
                    const handle = sourceControlStorage.forIntegration(integrationId, ops);
                    for (const id of await linkedGithubProjectRepositoryIds(handle, orgId, sourceIds)) {
                      const link = await handle.projectRepositories.get({ orgId, id });
                      if (link) await requestImport(ops, integrationId, orgId, link);
                    }
                  },
                }
              : {}),
            factoryReady,
            knowledgeEnabled,
            mcpEnabled,
            deploymentModelProviders,
            skills: this.#skills,
            knowledgeKey:
              this.#config.knowledge instanceof Knowledge
                ? this.#config.knowledge.id
                : this.#config.knowledge?.key.trim(),
            knowledgeScopes: this.#config.scopes,
            configVersion,
            boardRegistry: boards,
            ...(this.#projectBoards
              ? {
                  storedBoards: {
                    storage: storedBoardsStorage,
                    cache: this.#projectBoards,
                  },
                }
              : {}),
            factoryTransitionService: transitionService,
            factoryBoardEngine: boardEngine,
            runSlots: () => this.#dispatcher?.runSlots(),
            onFactoryRuntime: ({
              transitionService: runtimeTransitionService,
              boardEngine: runtimeBoardEngine,
              prepareBinding,
            }) => {
              this.#dispatcher ??= new FactoryDecisionDispatcher({
                controller,
                transitionService: runtimeTransitionService,
                boardEngine: runtimeBoardEngine,
                storage: storage.getDomain<WorkItemsStorage>('work-items'),
                audit: auditDomain,
                openRuns: openRunsStorage,
                boards: boards,
                // Kept without stored boards too, so intake order defers arrivals it can't decide.
                ...(this.#projectBoards
                  ? {
                      intakeRoutes: storedBoardsStorage,
                    }
                  : {}),
                maxInFlight: this.#config.dispatcher?.maxInFlight,
                maxInteractiveInFlight: this.#config.dispatcher?.maxInteractiveInFlight,
                factoryProjectExists: async ({ orgId, factoryProjectId }) => {
                  await factoryProjectsStorage.ensureReady();
                  return (await factoryProjectsStorage.get({ orgId, id: factoryProjectId })) !== null;
                },
                durableSessionExists: async session => {
                  await sourceControlStorage.ensureReady();
                  return sourceControlStorage.sessionExists(session);
                },
                reconcileToolResults: () => factoryProcessor?.reconcileBoundThreads() ?? Promise.resolve(),
                reconcileRunBinding: binding => factoryProcessor?.reconcileBinding(binding) ?? Promise.resolve(),
                prepareBinding,
                beforeSkillRun: async ({ item, binding, session }) => {
                  for (const integration of integrations) {
                    if (!integration.beforeWorkItemRun) continue;
                    await runIntegrationHook(integration.id, 'run-start', () =>
                      integration.beforeWorkItemRun!({ item, binding, thread: session.thread }),
                    );
                  }
                },
                ...(githubIntegration
                  ? {
                      dismissStaleReviews: async decision => {
                        await dismissStaleFactoryReviews(
                          githubIntegration.versionControl,
                          decision,
                          login => isFactoryGithubLogin(githubIntegration, login),
                          login =>
                            trustedCollaborator(githubIntegration, {
                              installationId: decision.installationId,
                              repository: decision.repository,
                              login,
                            }),
                        );
                      },
                      reportReviewStatus: createGithubReviewStatusReporter({
                        github: githubIntegration,
                        sourceControl: sourceControlStorage.forIntegration(githubIntegration.id),
                        workItems: workItemsStorage,
                        reviewerName: process.env.FACTORY_REVIEW_STATUS_NAME?.trim() || 'Factory',
                        ...reviewStatusAnimationFromEnv(process.env),
                      }),
                    }
                  : {}),
                primeCredentials: tenant => primeTenantCredentials({ tenant, credentials: modelCredentialsStorage }),
                reportRunEnd: createWorkItemRunEndReporter({
                  workItems: storage.getDomain<WorkItemsStorage>('work-items'),
                  reporting: factoryReporting,
                  onRunEnd: integrationsRunEnd,
                }),
                resolveLinkedWorkItemParentId: async ({ orgId, factoryProjectId, decision }) => {
                  if (decision.source !== 'github-pr') return null;
                  const repositoryId = decision.metadata?.githubRepositoryId;
                  const pullRequestNumber = decision.metadata?.githubPullRequestNumber;
                  if (typeof repositoryId !== 'number' || typeof pullRequestNumber !== 'number') return null;
                  return resolveFactoryPullRequestParentWorkItemId(
                    integrationStorage.forIntegration<
                      Record<string, unknown>,
                      Record<string, unknown>,
                      FactoryPullRequestProvenanceData
                    >('github'),
                    { orgId, factoryProjectId, repositoryId, pullRequestNumber },
                  );
                },
              });
            },
          }),
          ...projectRoutes.routes(),
          ...new SandboxEnvRoutes({
            auth: routeAuth,
            projects: factoryProjectsStorage,
            sandboxEnvs: sandboxEnvsStorage,
            writable: !secretsUnencrypted,
            audit: auditDomain,
            ...(environmentBuilds ? { onEnvironmentSaved: environmentBuilds.onEnvironmentSaved } : {}),
          }).routes(),
          ...buildFeedEventsRoutes({ auth: routeAuth, projects: factoryProjectsStorage, pubsub: eventBus }),
          ...auditDomain.routes(),
          // Connect/reconnect session minting for Platform-managed providers.
          // Server-side because only the deploy holds Platform machine
          // credentials; the SPA runs the OAuth popup with the minted token.
          ...(hasPlatformCredentials()
            ? buildPlatformConnectRoutes({
                auth: routeAuth,
                providers: integrations.flatMap(integration =>
                  isPlatformConnectProviderSource(integration) ? integration.platformConnectProviders() : [],
                ),
              })
            : []),
          buildConnectToolsRoute(routeAuth, connectToolsList),
          buildConnectToolListRoute(routeAuth, connectToolsList),
          buildToolCatalogRoute(routeAuth, {
            // The built-ins extraTools offers a person's session on this deployment.
            builtins: () => {
              // Sessions get Factory's tools once the board engine runs and the source-control domain is ready;
              // its own source-control tools need a provider instead.
              const sourceControlReady = storage.isDomainReady('source-control');
              const factoryTools = sourceControlReady && workItemsStorage !== undefined && boardEngine !== undefined;
              const sourceControl = sourceControlReady && sourceControlToolProviders.length > 0;
              const sandboxTools =
                factoryTools &&
                sessionRetirement !== undefined &&
                sandboxConfig !== undefined &&
                SELF_RECREATE_SANDBOX_PROVIDERS.has(sandboxConfig.provider);
              return FACTORY_SESSION_TOOLS.filter(tool =>
                tool.group === 'source_control'
                  ? sourceControl
                  : SANDBOX_TOOLS.has(tool.id)
                    ? sandboxTools
                    : factoryTools,
              );
            },
            integrations: toolIntegrations.map(({ integration, ready, ensureReady }) => ({
              id: integration.id,
              name: integrationDisplayName(integration.id),
              // As sessions merge them: an integration that isn't ready adds nothing, and one whose agent
              // tools fail still adds its session tools. Readiness gets the same deadline as the tools.
              resolveTools: async ({ requestContext }: { requestContext: RequestContext }) => {
                if (!ready && ensureReady) await resolveToolsInTime(ensureReady());
                let agentTools = {};
                let problem: string | undefined;
                if (integration.agentTools) {
                  try {
                    agentTools = await resolveToolsInTime(integration.agentTools({ requestContext }));
                  } catch (err) {
                    problem = err instanceof Error ? err.message : String(err);
                  }
                }
                const sessionTools = integration.sessionTools ? integration.sessionTools({ requestContext }) : {};
                return { agentTools, sessionTools, ...(problem === undefined ? {} : { problem }) };
              },
            })),
            // Resolved as sessions resolve them, but a Platform failure or a resolver that never settles
            // becomes the catalog's problem rather than an empty list.
            ...(configuredTools !== undefined
              ? {
                  extra: {
                    group: 'custom' as const,
                    resolveTools: ({ requestContext }: { requestContext: RequestContext }) =>
                      resolveToolsInTime(
                        Promise.resolve(
                          typeof configuredTools === 'function' ? configuredTools({ requestContext }) : configuredTools,
                        ),
                      ),
                  },
                }
              : 'projectId' in connectSetup
                ? {
                    extra: {
                      group: 'connect' as const,
                      resolveTools: async ({ requestContext }: { requestContext: RequestContext }) => {
                        const tools = await projectConnectTools(connectSetup.projectId)({ requestContext });
                        return Object.fromEntries(
                          Object.entries(tools).filter(([name]) => !connectToolExclusion(name)),
                        );
                      },
                    },
                  }
                : {}),
          }),
        ],
        buildServerConfig: () => {
          // MCP 2026-07-28 clients send `Mcp-*` headers on every request and
          // read the OAuth challenge from `WWW-Authenticate`; the deployer
          // merges these into its default allow/expose lists.
          const mcpCors = {
            allowHeaders: ['Mcp-Protocol-Version', 'Mcp-Method', 'Mcp-Name'],
            exposeHeaders: ['WWW-Authenticate'],
          };
          const cors = {
            cors: allowedOrigins.length ? { origin: allowedOrigins, credentials: true, ...mcpCors } : mcpCors,
          };
          // Log route errors with method/path/stack and answer with structured
          // JSON instead of an opaque `Internal Server Error`. Applied by the
          // deployer to both the top-level app and the custom-route sub-app.
          const onError = { onError: handleServerError };
          // Same-origin SPA: when a vite build is present (see resolveUiDistDir),
          // serve it at `/` from this server. Mounted last so the auth gate (when
          // enabled) covers it; it always passes `/api`, `/web`, `/auth` through.
          const uiDist = resolveUiDistDir();
          const spa = uiDist ? [createSpaStaticMiddleware(uiDist)] : [];
          const timing = factoryTimingEnabled ? [createRequestTimingMiddleware()] : [];
          const sessionActivity = createSessionActivityMiddleware(() => this.#sessionUnloader);
          const runStopMarker = createRunStopMarker({
            auth: routeAuth,
            workItems: () => (storage.isDomainReady('work-items') ? workItemsStorage : undefined),
            boardEngine: () => boardEngine,
            runInFlight: async sessionId =>
              (await this.#prepared?.base.controller.getSession(sessionId))?.stream.isActive() ?? false,
          });
          const boardRunGuard = createBoardRunGuard(() => Object.keys(this.#boardEngineWorkflows ?? {}));
          // The Factory's own MCP server takes `/api/mcp`, so the host's built-in one is off.
          // Otherwise the built-in endpoint reads workflow runs without passing the guard, so
          // the board engine's workflows are left out of it as well.
          const builtinMcp = {
            mcp: mcpEnabled
              ? { enabled: false }
              : {
                  exclude: {
                    workflows: [...Object.keys(this.#boardEngineWorkflows ?? {}), INTAKE_WORKFLOW_ID, DISCOVERY_ID],
                  },
                },
          };
          if (!auth) {
            // Auth disabled: no gate. Still prime the sentinel-local custom
            // provider snapshot so model calls see DB rows, then SPA + CORS.
            return {
              middleware: [
                ...timing,
                createReservedNotificationSourceGuard(),
                boardRunGuard,
                intakeRunGuard(Boolean(auth)),
                sessionActivity,
                runStopMarker,
                createFactoryInteractiveMarker(),
                createCustomProvidersPrimer({ auth: routeAuth, storage: customProvidersStorage, authEnabled: false }),
                ...spa,
              ],
              ...cors,
              ...onError,
              ...builtinMcp,
            };
          }

          // Ordered middleware. The deployer applies these AFTER its context
          // middleware sets `c.set('mastra', mastra)` and BEFORE routes, so:
          //   1. gate   — validates the auth session, stashes the user, and 401s /
          //               redirects unauthenticated requests. Skips public `/auth/*`.
          //      (then the reserved notification source guard, as without auth)
          //   2. access — 404s requests addressing another user's private session.
          //   3. primers — hydrate the caller's model-credential and custom
          //               provider snapshots so the request's first model call
          //               resolves tenant credentials and custom providers.
          //   4. spa    — serves the built UI for everything the server doesn't own.
          // `auth` also lands on `server.auth` so the core auth middleware (and
          // Studio's dual-auth routing — see `studio.auth` on the returned args)
          // authenticates core `/api/*` routes with the same provider.
          return {
            auth,
            middleware: [
              ...timing,
              createFactoryAuthGate(auth, authOptions),
              createUserProfileRecorder(userProfilesStorage),
              createReservedNotificationSourceGuard(),
              boardRunGuard,
              intakeRunGuard(Boolean(auth)),
              createSessionAccessGuard({
                auth: routeAuth,
                sessions: sourceControlSessions,
                projects: {
                  get: async args => {
                    if (!storage.isDomainReady('projects')) return null;
                    await factoryProjectsStorage.ensureReady();
                    return factoryProjectsStorage.get(args);
                  },
                },
                controller: () => this.#prepared?.base.controller,
              }),
              runStopMarker,
              sessionActivity,
              createTenantCredentialPrimer({ auth: routeAuth, credentials: modelCredentialsStorage }),
              createCustomProvidersPrimer({
                auth: routeAuth,
                storage: customProvidersStorage,
                authEnabled: Boolean(auth),
              }),
              ...spa,
            ],
            ...cors,
            ...onError,
            ...builtinMcp,
          };
        },
      }),
    );

    const notifyApprovalRequested = createSessionApprovalNotifier(sessionReports);
    prepared.base.controller.onSessionCreated(session => {
      observeSessionFirstMessage(session, {
        sourceControl: { sessions: sourceControlSessions },
      });
      observeSessionFirstExec(session, {
        sourceControl: { sessions: sourceControlSessions },
      });
      observeSessionThreadTitle(session, {
        sourceControl: { sessions: sourceControlSessions },
      });
      observeSessionRunEnd(session, { audit: auditDomain, openRuns: openRunsStorage });
      // A run the dispatcher no longer watches (a plan approved after its run parked) still ends
      // its phase: the board engine hears of every run end of a bound session.
      const runBinding = async () => {
        const row = await sourceControlSessions.getBySessionId(session.identity.getId());
        if (!row?.factoryProjectId) return null;
        return workItemsStorage.findActiveRunBindingForSession({
          orgId: row.orgId,
          factoryProjectId: row.factoryProjectId,
          sessionId: row.sessionId,
        });
      };
      observeSessionPhaseOutcome(session, {
        boardEngine: () => boardEngine,
        binding: runBinding,
        openRun: async () => {
          const threadId = session.thread.getId();
          return threadId ? (await openRunsStorage.listRunning(threadId)).at(-1)?.kickoffId : undefined;
        },
      });
      // A run that waits for a person's yes or no leaves its card waiting on that answer.
      const answersItself = (toolCallId: string) => this.#dispatcher?.autoApproves(toolCallId) ?? false;
      const waits = reportsTellingOfWaits({
        reportRunEnd: (outcome, since, run) =>
          reportSessionRunEnd({
            sessionId: session.identity.getId(),
            threadId: session.thread.getId(),
            outcome,
            since,
            ...(run ? { runId: run.id } : {}),
          }),
        notifyApproval: request =>
          notifyApprovalRequested({
            sessionId: session.identity.getId(),
            threadId: session.thread.getId(),
            ...request,
          }),
        runPaused: async () => {
          if (!boardEngine?.runPaused) return;
          const binding = await runBinding();
          if (binding) await boardEngine.runPaused(binding, 'approval');
        },
        answersItself,
      });
      // Every run end of a work or side session, and every tool call it holds for
      // approval, reaches whoever follows it, however the run started;
      // re-attached when a session is created again.
      observeSessionRunReports(session, waits.report, {
        onApprovalRequested: waits.onApprovalRequested,
        answersItself,
      });
      observeSessionMemoryFailurePosts(session, () => prepared.base.controller.getChannels());
      observeSessionThreadStamp(session);
      instrumentSessionFirstOutput(session);
    });

    // Blocking: `createSession` awaits the organization seed, the personal
    // default model and the Factory project restore, in that order.
    registerSessionHydration(prepared.base.controller, {
      sourceControlSessions,
      projects: factoryProjectsStorage,
      workItems: workItemsStorage,
      modelDefaults: modelDefaultsStorage,
    });

    // Factory tools fall in the SDK's `mcp` category (default `ask`); allow the
    // no-approval ones per session before the session's first turn.
    prepared.base.controller.onSessionCreated(
      session => applyFactoryToolPermissions(session, { sessions: sourceControlSessions }),
      { blocking: true },
    );

    if (this.#config.idleSessionUnload !== false) {
      this.#sessionUnloader = new SessionUnloader({
        controller: prepared.base.controller,
        invalidateSession: sessionId => workspaceRegistry.invalidateSession(sessionId),
        settle: waitForSessionRunAudit,
        idleMs: this.#config.idleSessionUnload?.idleMs,
        sweepIntervalMs: this.#config.idleSessionUnload?.sweepIntervalMs,
      });
    }

    this.#prepared = prepared;
    this.#factoryProcessor = factoryProcessor;

    // Chat-platform channels (Slack, Discord, …) contributed by integrations,
    // attached to the mounted controller so inbound platform messages reach
    // the same agents the web UI drives. READY integrations only — readiness
    // means the `channel-identity` domain's `init()` succeeded, so its link
    // table is queryable. Without it a sender can't be resolved to a tenant,
    // and attaching anyway would dispatch runs on default credentials.
    const channelRegistrations = integrationRegistrations.filter(
      ({ integration, ready }) => ready && integration.channels,
    );
    // `setChannels` replaces rather than merges, so a second provider would
    // silently never receive a message. Fail loud instead.
    if (channelRegistrations.length > 1) {
      throw new Error(
        `MastraFactory: integrations [${channelRegistrations
          .map(({ integration }) => integration.id)
          .join(', ')}] all provide channels, but only one may. Remove all but one.`,
      );
    }
    this.#channelShutdowns = [];
    for (const { integration } of channelRegistrations) {
      const context = buildIntegrationContext(
        {
          controller: prepared.base.controller,
          publicOrigin,
          auth: routeAuth,
          stateSigner,
          sandbox: sandboxConfig,
          factoryStorage: storage,
          integrationStorage,
          sourceControlStorage,
          integrations: integrationRegistrations,
          configVersion,
          boardRegistry: this.#projectBoards ?? this.#boards,
          // Only with the boards domain ready, as intake routes are.
          ...(this.#projectBoards ? { notRouted: storedBoardsStorage } : {}),
          factoryReady,
          domains,
          ...(githubIntegration ? { sourceControlOwnerId: 'github' } : {}),
        },
        integration.id,
      );
      // Integrations return a channels CONFIG; the factory owns construction and teardown.
      const channels = new AgentControllerChannels(withRunErrorsPostedOnce(integration.channels!(context)));
      prepared.base.controller.setChannels(channels);
      for (const adapter of Object.values(channels.adapters)) {
        const disconnect = (adapter as unknown as { disconnect?: () => Promise<void> }).disconnect;
        if (disconnect) this.#channelShutdowns.push(() => disconnect.call(adapter));
      }
    }

    // Integration lifecycle workers (e.g. polling an upstream without
    // webhooks): collected from READY integrations only, folded into the
    // constructor args so `new Mastra(...)` merges them with the default
    // workers and `finalize()`'s `startWorkers()` starts them alongside the
    // built-ins. Never passed for the disabled/not-ready case — a worker for
    // an unavailable integration must not run.
    const readyContexts = integrationRegistrations
      .filter(({ ready }) => ready)
      .map(({ integration }) => ({
        integration,
        context: buildIntegrationContext(
          {
            controller: prepared.base.controller,
            publicOrigin,
            auth: routeAuth,
            stateSigner,
            sandbox: sandboxConfig,
            factoryStorage: storage,
            integrationStorage,
            sourceControlStorage,
            integrations: integrationRegistrations,
            configVersion,
            boardRegistry: this.#projectBoards ?? this.#boards,
            ...(this.#keptCards ? { keptCards: this.#keptCards } : {}),
            // Only with the boards domain ready, as intake routes are.
            ...(this.#projectBoards ? { notRouted: storedBoardsStorage } : {}),
            ...(this.#boardSetup ? { boardSetup: this.#boardSetup } : {}),
            factoryReady,
            domains,
            // The Platform GitHub lane only receives pushes through its polling worker.
            ...(this.#environmentBuilds ? { onRepositoryPush: this.#environmentBuilds.onRepositoryPush } : {}),
            ...(githubIntegration ? { sourceControlOwnerId: 'github' } : {}),
          },
          integration.id,
        ),
      }));
    const requests = new DiscoveryRequests(storage.ops);
    const sources = new Map<string, DiscoverySource>();
    const discovery = discoveryWorkflow(requests, sources);
    const deliveries = new IntakeDeliveries(storage, secretEncryption);
    const evaluators = new Map<string, IntakeEvaluator>();
    for (const { integration, context } of readyContexts) {
      if (!factoryReady || !intakeReady) continue;
      if (
        integration.id === 'incidentio' &&
        (integration instanceof (await import('./integrations/incidentio/integration.js')).IncidentioIntegration ||
          integration instanceof
            (await import('./integrations/platform/incidentio/integration.js')).PlatformIncidentioIntegration)
      ) {
        const { incidentioIntake } = await import('./integrations/incidentio/issue-reconciler.js');
        const { incidentioReconciliationInterval } = await import('./integrations/incidentio/reconciliation-config.js');
        const adapter = incidentioIntake(
          integration,
          context,
          deliveries,
          'reconcileIntervalMs' in integration
            ? integration.reconcileIntervalMs
            : (incidentioReconciliationInterval() ?? 300000),
        );
        if (!adapter) continue;
        integration.requestDiscovery = () => requests.requestScan(integration.id);
        sources.set(integration.id, adapter.source);
        evaluators.set(integration.id, adapter.evaluate);
        continue;
      }
      if (
        integration.id === 'vanta' &&
        integration instanceof (await import('./integrations/platform/vanta/integration.js')).PlatformVantaIntegration
      ) {
        const { vantaIntake } = await import('./integrations/vanta/event-intake.js');
        const adapter = vantaIntake(integration, context, deliveries);
        if (!adapter) continue;
        integration.requestDiscovery = () => requests.requestScan(integration.id);
        sources.set(integration.id, adapter.source);
        evaluators.set(integration.id, adapter.evaluate);
        continue;
      }
      if (
        integration.id === 'jira' &&
        (integration instanceof (await import('./integrations/jira/integration.js')).JiraIntegration ||
          integration instanceof (await import('./integrations/platform/jira/integration.js')).PlatformJiraIntegration)
      ) {
        const { jiraIntake } = await import('./integrations/jira/issue-reconciler.js');
        const { jiraReconciliationInterval } = await import('./integrations/jira/reconciliation-config.js');
        const adapter = jiraIntake(
          integration,
          context,
          deliveries,
          'reconcileIntervalMs' in integration
            ? integration.reconcileIntervalMs
            : (jiraReconciliationInterval() ?? 300000),
        );
        if (!adapter) continue;
        integration.requestDiscovery = () => requests.requestScan(integration.id);
        sources.set(integration.id, adapter.source);
        evaluators.set(integration.id, adapter.evaluate);
        continue;
      }
      if (
        integration.id === 'linear' &&
        (integration instanceof (await import('./integrations/linear/integration.js')).LinearIntegration ||
          integration instanceof
            (await import('./integrations/platform/linear/integration.js')).PlatformLinearIntegration)
      ) {
        const { linearIntake } = await import('./integrations/linear/event-intake.js');
        const adapter = linearIntake(integration, context, deliveries);
        if (!adapter) continue;
        integration.requestDiscovery = () => requests.requestScan(integration.id);
        sources.set(integration.id, adapter.source);
        evaluators.set(integration.id, adapter.evaluate);
        continue;
      }
      if (integration instanceof GitLabIntegrationBase) {
        const rules = gitlabRules(integration, context);
        if (!rules) continue;
        integration.eventIntake = event => rules.accept(deliveries, event);
        const adapter = gitlabIntake(integration, context, rules, deliveries);
        integration.requestDiscovery = () => requests.requestScan(integration.id);
        evaluators.set(integration.id, adapter.evaluate);
        sources.set(integration.id, {
          ...adapter.discovery,
          backlog: async (row, check) => {
            const link = await context.storage.sourceControl.projectRepositories.get({ orgId: row.org, id: row.link });
            if (!link || link.connectionId !== row.connection || link.repositoryId !== row.repository) return;
            await ingestLinkedGitLabRepositoryBacklog({
              gitlab: integration,
              orgId: row.org,
              projectRepositoryId: row.link,
              ingestFactoryEvent: async event => {
                await check();
                return rules.accept(deliveries, event, {
                  orgId: row.org,
                  linkId: row.link,
                  generation: row.generation,
                });
              },
            });
          },
        });
        continue;
      }
      if (integration.id !== 'github') continue;
      if (
        !(integration instanceof GithubIntegration) &&
        !(
          integration instanceof
          (await import('./integrations/platform/github/integration.js')).PlatformGithubIntegration
        )
      )
        continue;
      const options = githubRulesOptions(integration, context);
      if (!options) continue;
      const intake = new GithubIntake(
        options,
        deliveries,
        input => integration.fetchIssueState(input),
        input => integration.fetchPullRequestState(input),
      );
      integration.eventIntake = intake;
      sources.set(integration.id, {
        integration: integration.id,
        ...githubDiscovery(
          options,
          intake,
          integration.discoveryIntervals,
          input => integration.fetchPullRequestState(input),
          openPullRequestLister(integration.versionControl),
          input => integration.fetchIssueState(input),
          input => integration.listOpenIssueStates(input),
          context.runtime?.keptCards,
        ),
        backlog: async (row, check) => {
          const link = await context.storage.sourceControl.projectRepositories.get({ orgId: row.org, id: row.link });
          if (!link || link.connectionId !== row.connection || link.repositoryId !== row.repository) return;
          await integration.ingestLinkedRepositoryBacklog({
            orgId: row.org,
            projectRepositoryId: row.link,
            scope: { check, id: row.generation },
          });
        },
      });
      evaluators.set(integration.id, (event, previous) => intake.evaluate(event, previous));
    }
    let intakeWorker: IntakeWorker | undefined;
    if (evaluators.size) {
      const workflows = await storage.getMastraStorage().getStore('workflows');
      if (!workflows?.supportsGuardedRunDeletes()) throw Error('Factory intake requires guarded workflow deletion');
      intakeWorker = new IntakeWorker(
        deliveries,
        createIntakeWorkflow(deliveries, (event, previous) => {
          const evaluate = evaluators.get(event.integrationId);
          if (!evaluate) throw Error('Intake adapter unavailable');
          return evaluate(event, previous);
        }),
      );
    }
    const integrationWorkers: MastraWorker[] = readyContexts.flatMap(({ integration, context }) =>
      integration.workers ? integration.workers(context) : [],
    );
    if (intakeWorker) integrationWorkers.push(intakeWorker);
    for (const source of sources.values())
      integrationWorkers.push(
        new DiscoveryWorker(`factory-discovery-${source.integration}`, requests, source, discovery),
      );
    // One event poller per deployment reads the platform event log of every
    // Platform integration's connections and routes each event to its
    // integration. Integrations without an event route add nothing.
    const eventRoutes = readyContexts.flatMap(({ integration, context }) => {
      if (!isPlatformConnectEventSource(integration)) return [];
      const route = integration.connectEventRoute(context);
      return route ? [route] : [];
    });
    if (eventRoutes.length > 0) {
      integrationWorkers.push(
        new PlatformConnectEventPoller({
          storage: integrationStorage.forIntegration(PLATFORM_CONNECT_EVENT_POLLER_STORAGE_ID),
          routes: eventRoutes,
        }),
      );
    }

    return {
      ...prepared.mastraArgs,
      // Same provider on `studio.auth` as on `server.auth` (buildServerConfig):
      // deployed factories must authenticate BOTH plain API callers and Studio
      // requests (`x-mastra-client-type: studio` routes to `studio.auth`).
      ...(auth ? { studio: { auth } } : {}),
      ...(integrationWorkers.length > 0 ? { workers: integrationWorkers } : {}),
      ...(intakeWorker || environmentBuilds || this.#boardEngineWorkflows
        ? {
            workflows: {
              ...this.#boardEngineWorkflows,
              ...(intakeWorker ? { [INTAKE_WORKFLOW_ID]: intakeWorker.workflow, [DISCOVERY_ID]: discovery } : {}),
              ...(environmentBuilds ? { [ENVIRONMENT_BUILD_WORKFLOW_ID]: environmentBuilds.workflow } : {}),
            },
          }
        : {}),
    };
  }

  /**
   * Post-construct boot: initialize the controller (which inherits the
   * constructed Mastra's storage) and start its workers. Call AFTER the entry
   * has run `new Mastra(prepare()'s args)`.
   */
  async finalize(): Promise<void> {
    if (!this.#prepared) {
      throw new Error('MastraFactory.finalize() called before prepare()');
    }
    await timedPhase('finalize.controller', () => this.#prepared!.finalize());
    await this.#environmentBuilds?.probeSchedules();
    await this.#warnIfDeferredNotificationsCannotDispatch();
    // In the background: waking sessions must not hold boot up.
    this.#continueParkedRunsInBackground();
    // Results written while no process was watching are caught up by the
    // dispatcher's first tick, in the background. Awaiting that walk here held
    // boot for one sequential pass over every active binding.
    // A thread's messages move before its run binding does, so a reconcile that
    // overlapped the migration can miss them. Catch up once the bindings moved.
    void this.#sessionResourceMigration
      ?.then(movedRunBindings => (movedRunBindings ? this.#factoryProcessor?.reconcileAllBoundThreads() : undefined))
      .catch(error =>
        console.warn(
          `[factory] reconciling bound threads after the session resource migration failed: ${error instanceof Error ? error.message : error}`,
        ),
      );
    this.#dispatcher?.start();
    this.#sessionUnloader?.start();
    this.#startSweeps();
    // After the dispatcher starts, so the walk reads its runs and queued decisions as they are; a
    // card it moves meanwhile is checked again inside the card's run, which reads the card afresh.
    this.#startAdoption();
    this.#startMetrics();
    // Outside the Mastra logger, which production runs at WARN. Under
    // `mastra factory dev` the CLI's ready banner reports boot time instead.
    if (bootDiagnosticsEnabled && this.#prepareStartedAt !== undefined)
      logTiming(`boot ${Math.round(performance.now() - this.#prepareStartedAt)}ms`);
    if (process.env.MASTRA_FACTORY_DEV === 'true') void logIntegrationSummary(this.#integrations);
  }

  /**
   * Session messages past the rate cap wait as deferred notifications, which
   * the core notification dispatch schedule delivers; it needs the storage's
   * schedules domain. Without a pubsub this process also delivers them itself,
   * but only for sessions loaded here: bringing an unloaded session back is
   * the schedule's job. Every shipped storage has the domain. A host with no
   * storage yet has nothing to check.
   */
  async #warnIfDeferredNotificationsCannotDispatch(): Promise<void> {
    const storage = this.#prepared?.base.controller.getMastra()?.getStorage();
    if (!storage || (await storage.getStore('schedules'))) return;
    console.warn(
      this.#config.pubsub
        ? '[factory] the storage has no schedules domain, so deferred notifications are never delivered. ' +
            'Session messages held back by the rate cap stay pending. Use a storage adapter that implements schedules.'
        : '[factory] the storage has no schedules domain, so deferred notifications only reach sessions loaded ' +
            'in this process. Session messages held back by the rate cap for any other session stay pending. ' +
            'Use a storage adapter that implements schedules.',
    );
  }

  /** Once a minute, an engine that keeps deadlines looks at the cards past theirs. */
  #startSweeps(): void {
    const engine = this.#boardEngine;
    if (this.#stopSweeps || !engine?.sweep) return;
    let sweeping: Promise<void> | undefined;
    const timer = setInterval(() => {
      // A sweep slower than a minute isn't stacked up behind by the next.
      if (sweeping) return;
      sweeping = engine.sweep!(Date.now(), engine)
        .catch(error =>
          console.warn(`[factory] sweeping board runs failed: ${error instanceof Error ? error.message : error}`),
        )
        .finally(() => (sweeping = undefined));
    }, SWEEP_INTERVAL_MS);
    timer.unref();
    // Stopped, no sweep starts; one going gets a while to finish before what it stops runs or moves
    // cards with shuts down, but a stalled one doesn't hold shutdown up.
    this.#stopSweeps = async () => {
      clearInterval(timer);
      if (!sweeping) return;
      let waited: ReturnType<typeof setTimeout> | undefined;
      const stalled = new Promise<'stalled'>(resolve => {
        waited = setTimeout(() => resolve('stalled'), SWEEP_DRAIN_MS);
        waited.unref();
      });
      if ((await Promise.race([sweeping, stalled])) === 'stalled') {
        console.warn(
          `[factory] a board run sweep was still going ${SWEEP_DRAIN_MS} ms into shutdown; shutting down anyway`,
        );
      }
      clearTimeout(waited);
    };
  }

  /**
   * In the background, cards filed under another engine get board runs: at boot, then every few
   * minutes, which takes on the cards processes on an engine that keeps no records moved or filed
   * meanwhile (the replicas a rolling deploy onto this engine hasn't replaced yet).
   */
  #startAdoption(): void {
    const adopt = this.#adoptOpenCards;
    this.#adoptOpenCards = undefined;
    if (!adopt) return;
    const stopped = new AbortController();
    let adopting: Promise<void> | undefined;
    const walk = () => {
      // A walk slower than the interval isn't stacked up behind by the next.
      if (adopting || stopped.signal.aborted) return;
      adopting = adopt(stopped.signal)
        .then(({ adopted, skipped, failed }) => {
          if (adopted > 0 || failed > 0) {
            console.info(
              `[factory] adopted ${adopted} open card(s) onto board runs (${skipped} skipped, ${failed} failed)`,
            );
          }
        })
        .catch(error =>
          console.warn(`[factory] adopting open cards failed: ${error instanceof Error ? error.message : error}`),
        )
        .finally(() => (adopting = undefined));
    };
    walk();
    const timer = setInterval(walk, ADOPTION_INTERVAL_MS);
    timer.unref();
    // Shutdown starts no walk and adopts no further card, and waits for the ones being adopted.
    this.#stopAdoption = async () => {
      clearInterval(timer);
      stopped.abort();
      await adopting;
    };
  }

  #startMetrics(): void {
    if (this.#stopMetrics) return;
    const getMastra = () => this.#prepared?.base.controller.getMastra();
    this.#stopMetrics = startFactoryMetrics(
      this.#metrics,
      { getMetrics: () => getMastra()?.metrics, getLogger: () => getMastra()?.getLogger() },
      {
        storage: this.#config.storage.getMastraStorage(),
        vector: this.#config.vector,
        pubsub: this.#config.pubsub,
        integrationIds: this.#integrations.map(integration => integration.id),
      },
    );
  }

  /** Stop Factory-owned background work and channel transports before the host process shuts down. */
  /**
   * Continues the runs parked before the engine upgrade, in the background. A pass that left runs
   * parked (a continuation that failed, or another process's not yet sent) or could not list them
   * goes again after the time a stored continuation gets before this process sends it itself, up
   * to `passesLeft` passes in all; whatever is still parked then waits for the next boot.
   */
  #continueParkedRunsInBackground(passesLeft = PARKED_RUN_PASSES): void {
    const again = () => {
      if (passesLeft <= 1 || this.#shutdownPromise) return;
      this.#continuePlainParkedRunsRetry = setTimeout(() => {
        this.#continuePlainParkedRunsRetry = undefined;
        this.#continueParkedRunsInBackground(passesLeft - 1);
      }, UNSENT_GRACE_MS);
      this.#continuePlainParkedRunsRetry.unref?.();
    };
    void this.#continuePlainParkedRuns?.().then(
      ({ continued, leftParked }) => {
        if (continued > 0) console.info(`[factory] continued ${continued} run(s) parked before the engine upgrade`);
        if (leftParked > 0) again();
      },
      error => {
        console.warn(
          `[factory] continuing runs parked before the engine upgrade failed: ${error instanceof Error ? error.message : error}`,
        );
        again();
      },
    );
  }

  async shutdown(): Promise<void> {
    if (this.#shutdownPromise) return this.#shutdownPromise;
    clearTimeout(this.#continuePlainParkedRunsRetry);
    this.#continuePlainParkedRunsRetry = undefined;

    const channelShutdowns = this.#channelShutdowns;
    this.#channelShutdowns = [];
    const shutdownPromise = (async () => {
      const unsubscribeDispatchWakes = this.#unsubscribeDispatchWakes;
      this.#unsubscribeDispatchWakes = undefined;
      const unsubscribeSandboxEnvChanges = this.#unsubscribeSandboxEnvChanges;
      this.#unsubscribeSandboxEnvChanges = undefined;
      const unsubscribeBoardChanges = this.#unsubscribeBoardChanges;
      this.#unsubscribeBoardChanges = undefined;
      await unsubscribeBoardChanges?.then(unsubscribe => unsubscribe?.()).catch(() => undefined);
      await unsubscribeSandboxEnvChanges?.then(unsubscribe => unsubscribe?.()).catch(() => undefined);
      const unsubscribeLinkedRepositoryChanges = this.#unsubscribeLinkedRepositoryChanges;
      this.#unsubscribeLinkedRepositoryChanges = undefined;
      await unsubscribeLinkedRepositoryChanges?.then(unsubscribe => unsubscribe()).catch(() => undefined);
      const unsubscribeSessionListChanges = this.#unsubscribeSessionListChanges;
      this.#unsubscribeSessionListChanges = undefined;
      await unsubscribeSessionListChanges?.then(unsubscribe => unsubscribe()).catch(() => undefined);
      await unsubscribeDispatchWakes
        ?.then(unsubscribe => unsubscribe?.())
        .catch(error =>
          console.warn(
            `[factory] unsubscribing from dispatcher wakes failed: ${error instanceof Error ? error.message : error}`,
          ),
        );
      const stopSweeps = this.#stopSweeps;
      this.#stopSweeps = undefined;
      const stopAdoption = this.#stopAdoption;
      this.#stopAdoption = undefined;
      await Promise.all([stopSweeps?.(), stopAdoption?.()]);
      const stopMetrics = this.#stopMetrics;
      this.#stopMetrics = undefined;
      await stopMetrics?.().catch(() => undefined);
      const backfill = this.#workItemSplitBackfill;
      backfill?.controller.abort();
      const sessionUnloader = this.#sessionUnloader;
      this.#sessionUnloader = undefined;
      await sessionUnloader?.stop();
      const results = await Promise.allSettled([
        this.#dispatcher?.stop() ?? Promise.resolve(),
        // Stops between cards; failures are already logged.
        backfill?.promise ?? Promise.resolve(),
        ...channelShutdowns.map(async shutdown => shutdown()),
      ]);
      results.slice(2).forEach((result, index) => {
        if (result.status === 'rejected') this.#channelShutdowns.push(channelShutdowns[index]!);
      });
      const failure = results.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    })();
    this.#shutdownPromise = shutdownPromise;
    try {
      await shutdownPromise;
    } finally {
      if (this.#shutdownPromise === shutdownPromise) this.#shutdownPromise = undefined;
    }
  }
}
