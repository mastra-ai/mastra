import type { BackgroundTask } from '../../background-tasks/types';
import type { ScoreRowData } from '../../evals/types';
import type { StorageThreadType } from '../../memory/types';
import type { VaultSession } from '../../vault/ee';
import type {
  StorageAgentType,
  StorageMCPClientType,
  StorageMCPServerType,
  StorageMessageType,
  StoragePromptBlockType,
  StorageResourceType,
  StorageScorerDefinitionType,
  StorageFavoriteType,
  StorageWorkspaceType,
  StorageSkillType,
  StorageToolProviderConnection,
  StorageWorkflowRun,
  ObservationalMemoryRecord,
  DatasetRecord,
  DatasetItemRow,
  DatasetVersion,
  Experiment,
  ExperimentResult,
} from '../types';
import type { AgentVersion } from './agents';
import type { MCPClientVersion } from './mcp-clients';
import type { MCPServerVersion } from './mcp-servers';
import type { ThreadExecution } from './memory/base';
import type { TraceEntry } from './observability';
import type { FeedbackRecord } from './observability/feedback';
import type { LogRecord } from './observability/logs';
import type { MetricRecord } from './observability/metrics';
import type { ScoreRecord } from './observability/scores';
import type { PromptBlockVersion } from './prompt-blocks';
import type { Schedule, ScheduleTrigger } from './schedules/base';
import type { ScorerDefinitionVersion } from './scorer-definitions';
import type { SkillVersion } from './skills';
import type { StorageVaultGrant } from './vault/base';
import type { WorkflowDefinition } from './workflow-definitions';
import type { StoredStateColumns, WorkflowRunEntry, WorkflowRunHeader } from './workflows/journal';
import type { WorkspaceVersion } from './workspaces';

/**
 * InMemoryDB is a thin database layer for in-memory storage.
 * It holds all the Maps that store data, similar to how a real database
 * connection (pg-promise client, libsql client) is shared across domains.
 *
 * Each domain receives a reference to this db and operates on the relevant Maps.
 */
export class InMemoryDB {
  readonly threads = new Map<string, StorageThreadType>();
  /**
   * Message rows. A row under `pendingQueueThreadId(T)`, `takenQueueThreadId(T)` or `queuedQueueThreadId(T)` is an agent
   * signal queued for thread T, not part of any thread.
   */
  readonly messages = new Map<string, StorageMessageType>();
  /** Each thread's signal run id, keyed by thread id. Kept apart from `threads` so thread reads never return it. */
  readonly signalRunIds = new Map<string, string>();
  /** The execution admitted with each thread's signal run, valid only while its runId is the signal run. */
  readonly signalExecutions = new Map<string, ThreadExecution>();
  readonly resources = new Map<string, StorageResourceType>();
  readonly workflows = new Map<string, StorageWorkflowRun>();
  /** Storage v2 run headers, keyed like `workflows`. */
  readonly workflowRunHeaders = new Map<
    string,
    {
      workflow_name: string;
      run_id: string;
      resourceId?: string;
      header: WorkflowRunHeader;
      lastSeq: number;
      runToken: string;
      /** See `StoredWorkflowRunHeader.startStateSeq`. */
      startStateSeq: number;
      /** Set once another run's `state-base`, or a draft, builds on this run's state: its checkpoints then keep the earlier state entries. */
      stateShared?: boolean;
      createdAt: Date;
      updatedAt: Date;
    } & StoredStateColumns
  >();
  /** Storage v2 run entries in `seq` order, keyed like `workflowRunHeaders`. */
  readonly workflowRunEntries = new Map<string, WorkflowRunEntry[]>();
  /** Workflows-domain run ownership, keyed by runId. */
  readonly runOwners = new Map<
    string,
    { generation: number; ownerId: string; leaseExpiresAt: Date | null; updatedAt: Date }
  >();
  /** Memory-domain run fences, keyed by runId. */
  readonly runFences = new Map<string, { generation: number; ownerId: string }>();
  readonly workflowDefinitions = new Map<string, WorkflowDefinition>();
  readonly scores = new Map<string, ScoreRowData>();
  readonly traces = new Map<string, TraceEntry>();
  readonly metricRecords: MetricRecord[] = [];
  readonly logRecords: LogRecord[] = [];
  readonly scoreRecords: ScoreRecord[] = [];
  readonly feedbackRecords: FeedbackRecord[] = [];
  observabilityNextCursorId = 1;
  readonly traceCursorIds = new Map<string, number>();
  readonly branchCursorIds = new Map<string, number>();
  readonly metricCursorIds = new Map<MetricRecord, number>();
  readonly logCursorIds = new Map<LogRecord, number>();
  readonly scoreCursorIds = new Map<ScoreRecord, number>();
  readonly feedbackCursorIds = new Map<FeedbackRecord, number>();
  readonly agents = new Map<string, StorageAgentType>();
  readonly agentVersions = new Map<string, AgentVersion>();
  readonly promptBlocks = new Map<string, StoragePromptBlockType>();
  readonly promptBlockVersions = new Map<string, PromptBlockVersion>();
  readonly scorerDefinitions = new Map<string, StorageScorerDefinitionType>();
  readonly scorerDefinitionVersions = new Map<string, ScorerDefinitionVersion>();
  readonly mcpClients = new Map<string, StorageMCPClientType>();
  readonly mcpClientVersions = new Map<string, MCPClientVersion>();
  readonly mcpServers = new Map<string, StorageMCPServerType>();
  readonly mcpServerVersions = new Map<string, MCPServerVersion>();
  readonly workspaces = new Map<string, StorageWorkspaceType>();
  readonly workspaceVersions = new Map<string, WorkspaceVersion>();
  readonly skills = new Map<string, StorageSkillType>();
  readonly skillVersions = new Map<string, SkillVersion>();
  /**
   * Favorites keyed by `${userId}\u0000${entityType}\u0000${entityId}`. The
   * favorites domain owns reads/writes; this Map lives on InMemoryDB so the
   * favorites domain can also mutate `agents` / `skills` `favoriteCount` atomically
   * within the same synchronous block.
   */
  readonly favorites = new Map<string, StorageFavoriteType>();
  /** Observational memory records, keyed by resourceId, each holding array of records (generations) */
  readonly observationalMemory = new Map<string, ObservationalMemoryRecord[]>();

  // Dataset domain maps
  readonly datasets = new Map<string, DatasetRecord>();
  readonly datasetItems = new Map<string, DatasetItemRow[]>();
  readonly datasetVersions = new Map<string, DatasetVersion>();

  // Experiment domain maps
  readonly experiments = new Map<string, Experiment>();
  readonly experimentResults = new Map<string, ExperimentResult>();

  // Background tasks domain
  readonly backgroundTasks = new Map<string, BackgroundTask>();

  // Schedules domain
  readonly schedules = new Map<string, Schedule>();
  readonly scheduleTriggers: ScheduleTrigger[] = [];

  /**
   * Tool provider connections keyed by `${authorId}\u0000${providerId}\u0000${connectionId}`.
   */
  readonly toolProviderConnections = new Map<string, StorageToolProviderConnection>();
  readonly vaultBindings = new Map<string, string>();
  readonly vaultSessions = new Map<string, VaultSession>();
  readonly vaultGrants = new Map<string, StorageVaultGrant>();

  /**
   * Clears all data from all collections.
   * Useful for testing.
   */
  clear(): void {
    this.threads.clear();
    this.messages.clear();
    this.signalRunIds.clear();
    this.signalExecutions.clear();
    this.resources.clear();
    this.workflows.clear();
    this.workflowRunHeaders.clear();
    this.workflowRunEntries.clear();
    this.runOwners.clear();
    this.runFences.clear();
    this.workflowDefinitions.clear();
    this.scores.clear();
    this.traces.clear();
    this.metricRecords.length = 0;
    this.logRecords.length = 0;
    this.scoreRecords.length = 0;
    this.feedbackRecords.length = 0;
    this.observabilityNextCursorId = 1;
    this.traceCursorIds.clear();
    this.branchCursorIds.clear();
    this.metricCursorIds.clear();
    this.logCursorIds.clear();
    this.scoreCursorIds.clear();
    this.feedbackCursorIds.clear();
    this.agents.clear();
    this.agentVersions.clear();
    this.promptBlocks.clear();
    this.promptBlockVersions.clear();
    this.scorerDefinitions.clear();
    this.scorerDefinitionVersions.clear();
    this.mcpClients.clear();
    this.mcpClientVersions.clear();
    this.mcpServers.clear();
    this.mcpServerVersions.clear();
    this.workspaces.clear();
    this.workspaceVersions.clear();
    this.skills.clear();
    this.skillVersions.clear();
    this.favorites.clear();
    this.observationalMemory.clear();
    this.datasets.clear();
    this.datasetItems.clear();
    this.datasetVersions.clear();
    this.experiments.clear();
    this.experimentResults.clear();
    this.backgroundTasks.clear();
    this.schedules.clear();
    this.scheduleTriggers.length = 0;
    this.toolProviderConnections.clear();
    this.vaultBindings.clear();
    this.vaultSessions.clear();
    this.vaultGrants.clear();
  }
}
