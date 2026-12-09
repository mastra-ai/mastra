export {
  BoardDefinitionError,
  createBoardRegistry,
  DEFAULT_PHASE_CONTEXT,
  defaultBoards,
  defineBoard,
  FACTORY_AGENT_ID,
  workBoard,
} from './boards/index.js';
export type {
  BoardAgent,
  BoardDefinition,
  BoardEventIntegration,
  BoardEventRules,
  BoardPhase,
  BoardPhaseDefinition,
  BoardPhaseExitTool,
  BoardPhaseOutcome,
  BoardPhaseRunner,
  BoardRegistry,
  BoardTransition,
  BoardTransitionPolicy,
  BoardTransitionPolicyContext,
  BoardTransitionPolicyResult,
  InstalledBoard,
  WorkBoardPhase,
} from './boards/index.js';
export { BoardWriteError } from './boards/board-writes.js';
export { boardDefinitionOf } from './boards/stored-board.js';
export { workSeedWithTriage } from './boards/work-seeds.js';
export type { StoredBoardInput, StoredBoardScope, StoredPhaseInput } from './storage/domains/boards/base.js';
export { primarySource } from '@internal/factory-contract';
export type {
  FactoryTransitionResult,
  RuleCondition,
  RuleGroup,
  RuleOperator,
  WorkItemProvider,
  WorkItemRow,
  WorkItemSourceRow,
} from '@internal/factory-contract';
export { MastraFactory } from './factory.js';
export type {
  FactoryTools,
  MastraArgs,
  MastraFactoryConfig,
  MastraFactorySandboxConfig,
  MastraFactorySandboxOption,
  FactorySandboxStart,
} from './factory.js';
export { defineMigration } from './migrations/define.js';
export type {
  FactoryDataMigration,
  FactoryMigration,
  FactoryMigrationContext,
  FactoryMigrationCursor,
  FactoryMigrationKind,
  FactoryMigrationRollout,
  FactoryMigrationScope,
  FactoryMigrationTarget,
  FactorySchemaMigration,
} from './migrations/define.js';
export { migrateFactoryStorage } from './migrations/index.js';
export type { MigrateFactoryStorageOptions } from './migrations/index.js';
export type { ProjectScope as MigrationProjectScope } from './migrations/inventory.js';
export type { MigrationScopeStatus } from './migrations/journal.js';
export type {
  MigrationEntryReport,
  MigrationMissingCollection,
  MigrationMode,
  MigrationRunOutcome,
  MigrationRunReport,
  MigrationScopeCounts,
} from './migrations/report.js';
export { runFactoryMigrateCommand } from './migrations/cli.js';
export type { FactoryMigrateTarget, RunFactoryMigrateCommandOptions } from './migrations/cli.js';
export { DispatcherBoardEngine, createDispatcherBoardEngine } from './board-engine/engine.js';
export { createFactoryOutcomeTools } from './rules/tools.js';
export { openChangeRequestWith } from './rules/self-review-tool.js';
export type { OpenChangeRequest } from './rules/self-review-tool.js';
export { exitApproved, exitOutcome, exitRefused, readExitResult } from './rules/exit-result.js';
export type { FactoryExitResult } from './rules/exit-result.js';
export { applyPhaseOutcome } from './rules/phase-outcome-move.js';
export { adoptOpenCards } from './board-engine/adopt-open-cards.js';
export { WorkflowBoardEngine, createWorkflowBoardEngine } from './board-engine/workflow-engine.js';
export type { WorkflowBoardEngineOptions } from './board-engine/workflow-engine.js';
export { FACTORY_BOARD_WORKFLOW_ID, FACTORY_CARD_STEP_STATES, boardRunId } from './board-engine/board-workflow.js';
export type { FactoryCardRunState } from './board-engine/board-workflow.js';
export type {
  FactoryBoardEngine,
  FactoryBoardEngineContext,
  FactoryBoardEngineFactory,
  FactoryCardSeat,
  FactoryCardStop,
  FactoryStoppedBy,
  FactoryRunFailure,
  FactorySubmittedMove,
} from './board-engine/engine.js';
export type { FactoryTransitionRequest } from './rules/transition-service.js';
export type { FactoryMetricsOptions, MetricGroup } from './metrics/index.js';
export { LocalFactorySandbox, type LocalFactorySandboxOptions } from './sandbox/local-factory-sandbox.js';
export type { FactorySandboxContext, SessionSetupGate, SessionSetupRun } from './sandbox/session-sandbox.js';
export { ChannelIdentityStorage } from './storage/domains/channel-identity/base.js';
export type {
  ChannelAccountLink,
  ChannelAccountLinkEntry,
  ChannelAccountLinkKey,
  ChannelAccountLinkNames,
} from './storage/domains/channel-identity/base.js';
export { FactoryProjectsStorage } from './storage/domains/projects/base.js';
export type { FactoryProject } from './storage/domains/projects/base.js';
export { FactoryRunBindingRevokedError, WorkItemsStorage } from './storage/domains/work-items/base.js';
export type { CreateWorkItemInput, Card, BoardItemRow } from './storage/domains/work-items/base.js';
export { createStateSigner } from './state-signing.js';
export type { StateSigner, StateTenant } from './state-signing.js';
export { createFactorySecretEncryption, createPlaintextFactorySecretEncryption } from './secret-encryption.js';
export type {
  DecryptedFactorySecret,
  FactorySecretEncryption,
  FactorySecretEncryptionConfig,
  FactorySecretEncryptionKey,
} from './secret-encryption.js';
export { createFactoryRouteAuth } from './auth.js';
export type { RouteAuth } from './routes/route.js';
// The integration seam, so a host can implement `FactoryIntegration` from
// outside this package — the contract's stated design for third parties.
// Built-ins (GitHub, Linear, Slack) implement the same interface from inside.
export type {
  FactoryIntegration,
  IntegrationContext,
  IntegrationHooks,
  IntegrationTools,
} from './integrations/base.js';
export type { ReviewedChangeRequest, PublishReviewedCommitCheckInput } from './session/source-control-tools.js';
export type { CommitCheck, CommitCheckStatus } from './capabilities/version-control.js';
export { platformConnectTools } from './integrations/platform/connect/session-tools.js';
