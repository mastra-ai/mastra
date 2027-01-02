import type { z } from 'zod/v4';
import type { AgentExecutionOptionsBase } from '../agent/agent.types';
import type { SerializedError } from '../error';
import type { ScoringSamplingConfig, ScoringSource } from '../evals/types';
import type { MastraDBMessage, StorageThreadType, SerializedMemoryConfig } from '../memory/types';
import type { ProcessorPhase } from '../processor-provider';
import { getZodInnerType, getZodTypeName } from '../utils/zod-utils';
import type { StepResult, WorkflowRunState, WorkflowRunStatus } from '../workflows';

export type StoragePagination = {
  page: number;
  perPage: number | false;
};

export type StorageColumnType = 'text' | 'timestamp' | 'uuid' | 'jsonb' | 'integer' | 'float' | 'bigint' | 'boolean';

export interface StorageColumn {
  type: StorageColumnType;
  primaryKey?: boolean;
  nullable?: boolean;
  references?: {
    table: string;
    column: string;
  };
}

export interface StorageTableConfig {
  columns: Record<string, StorageColumn>;
  compositePrimaryKey?: string[];
}
export interface WorkflowRuns {
  runs: WorkflowRun[];
  total: number;
}

export interface StorageWorkflowRun {
  workflow_name: string;
  run_id: string;
  resourceId?: string;
  snapshot: WorkflowRunState | string;
  createdAt: Date;
  updatedAt: Date;
}
export interface WorkflowRun {
  workflowName: string;
  runId: string;
  snapshot: WorkflowRunState | string;
  createdAt: Date;
  updatedAt: Date;
  resourceId?: string;
  /**
   * Set to 2 for runs stored as a header plus entries. Absent for v1 runs.
   * @experimental
   */
  storageVersion?: 2;
}

export type PaginationInfo = {
  total: number;
  page: number;
  /**
   * Number of items per page, or `false` to fetch all records without pagination limit.
   * When `false`, all matching records are returned in a single response.
   */
  perPage: number | false;
  hasMore: boolean;
};

export type MastraMessageFormat = 'v1' | 'v2';

export type StorageMetadataFilterValue = string | number | boolean | null;

export type StorageMetadataFilter = Record<string, StorageMetadataFilterValue>;

/**
 * Common options for listing messages (pagination, filtering, ordering)
 */
type StorageListMessagesOptions = {
  include?: {
    id: string;
    threadId?: string;
    withPreviousMessages?: number;
    withNextMessages?: number;
  }[];
  /**
   * Number of items per page, or `false` to fetch all records without pagination limit.
   * Defaults to 40 if not specified.
   */
  perPage?: number | false;
  /**
   * Zero-indexed page number for pagination.
   * Defaults to 0 if not specified.
   */
  page?: number;
  filter?: {
    dateRange?: {
      start?: Date;
      end?: Date;
      /**
       * When true, excludes the start date from results (uses > instead of >=).
       * Useful for cursor-based pagination to avoid duplicates.
       * @default false
       */
      startExclusive?: boolean;
      /**
       * When true, excludes the end date from results (uses < instead of <=).
       * Useful for cursor-based pagination to avoid duplicates.
       * @default false
       */
      endExclusive?: boolean;
    };
    /**
     * Filter messages by shallow scalar metadata key-value pairs from message content metadata.
     * All specified key-value pairs must match with exact type equality (AND logic).
     * Keys must start with a letter or underscore, contain only letters, numbers, and underscores,
     * be at most 128 characters, and cannot be `__proto__`, `prototype`, or `constructor`.
     */
    metadata?: StorageMetadataFilter;
  };
  orderBy?: StorageOrderBy<'createdAt'>;
  /**
   * Whether to compute the total count of matching messages.
   *
   * Defaults to `true` to preserve Studio pagination, which relies on `total`.
   * Callers that only need a bounded window of recent messages (e.g. agent
   * last-N reads) can pass `false` so the store skips the `COUNT(*)` work and
   * derives `hasMore` from a single extra row. When `false`, `total` is not a
   * reliable count and should not be used for pagination math.
   */
  includeTotal?: boolean;
};

/**
 * Input for listing messages by thread ID.
 * The resource ID can be optionally provided to filter messages within the thread.
 */
export type StorageListMessagesInput = StorageListMessagesOptions & {
  /**
   * Thread ID(s) to query messages from.
   */
  threadId: string | string[];
  /**
   * Optional resource ID to further filter messages within the thread(s).
   */
  resourceId?: string;
};

export type StorageListMessagesOutput = PaginationInfo & {
  messages: MastraDBMessage[];
};

/**
 * Input for listing messages by resource ID only (across all threads).
 * Used by Observational Memory and LongMemEval for resource-scoped queries.
 */
export type StorageListMessagesByResourceIdInput = StorageListMessagesOptions & {
  /**
   * Resource ID to query ALL messages for the resource across all threads.
   */
  resourceId: string;
};

export type StorageListWorkflowRunsInput = {
  workflowName?: string;
  fromDate?: Date;
  toDate?: Date;
  /**
   * Number of items per page, or `false` to fetch all records without pagination limit.
   * When undefined, returns all workflow runs without pagination.
   * When both perPage and page are provided, pagination is applied.
   */
  perPage?: number | false;
  /**
   * Zero-indexed page number for pagination.
   * When both perPage and page are provided, pagination is applied.
   * When either is undefined, all results are returned.
   */
  page?: number;
  resourceId?: string;
  /**
   * Best-effort narrowing filter on the thread id embedded in the snapshot JSON.
   *
   * Unlike `resourceId`, the thread id is not a column — it lives inside the
   * snapshot at one of two locations (see `getSnapshotMemoryInfo` in
   * `domains/workflows/snapshot-memory-info.ts` for the canonical extraction):
   * 1. agentic-loop: `context.<suspended step>.suspendPayload.__streamState.messageList.memoryInfo.threadId`
   * 2. durable loop: `context.input.messageListState.memoryInfo.threadId`
   *
   * Adapters MAY ignore this field entirely (returning a superset), but MUST
   * NOT exclude rows the canonical extraction would match. Callers must
   * re-verify the thread id on returned rows; most adapters currently ignore
   * the field and only jsonb/json-capable stores (e.g. pg, libsql) push it down.
   */
  threadId?: string;
  status?: WorkflowRunStatus;
  /**
   * When true, callers only need run metadata. Adapters MAY reduce each run's
   * snapshot to `{ status, timestamp, parentWorkflow?: { workflowId, runId } }`
   * to avoid loading the full snapshot. A reduced snapshot has no `context` or
   * any other snapshot field, and leaves out `status` or `timestamp` when the
   * run has none. `parentWorkflow` is present only when the run's parent has
   * both IDs, and is never `null`. Every other run field is unchanged.
   * Adapters that ignore this return full snapshots; every adapter that
   * supports run fencing reduces them.
   */
  summary?: boolean;
};

export type StorageListThreadsInput = {
  /**
   * Number of items per page, or `false` to fetch all records without pagination limit.
   * Defaults to 100 if not specified.
   */
  perPage?: number | false;
  /**
   * Zero-indexed page number for pagination.
   * Defaults to 0 if not specified.
   */
  page?: number;
  orderBy?: StorageOrderBy;
  /**
   * Filter options for querying threads.
   */
  filter?: {
    /**
     * Filter threads by resource ID.
     */
    resourceId?: string;
    /**
     * Filter threads by metadata key-value pairs.
     * All specified key-value pairs must match (AND logic).
     */
    metadata?: Record<string, unknown>;
  };
};

export type StorageListThreadsOutput = PaginationInfo & {
  threads: StorageThreadType[];
};

export type BranchThreadInput = {
  threadId: string;
  branchPointMessageId: string;
  title?: string;
  metadata?: Record<string, unknown>;
};

export type PublicThreadBranchMetadata = {
  parentThreadId: string;
  branchPointMessageId: string;
  branchPointCreatedAt: Date;
  branchCreatedAt: Date;
};

/** @internal Framework-owned branch state persisted in thread metadata. */
export type InternalThreadBranchMetadata = PublicThreadBranchMetadata & {
  observationalMemoryThreadId: string;
  state: 'pending' | 'ready';
};

export type BranchThreadOutput = {
  thread: StorageThreadType;
  /** The actual shared prefix ends before the first waiting tool call, if any. */
  branch: PublicThreadBranchMetadata;
  /** Original to child IDs for messages copied after the shared prefix. Look up a requested
   * fork ID in this map if it was copied. Fully stripped rows have no entry. Omitted when empty. */
  copiedMessageIds?: Record<string, string>;
};

export type GetThreadBranchInput = {
  threadId: string;
};

export type ListThreadBranchesInput = {
  threadId: string;
  page?: number;
  perPage?: number | false;
};

export type ListThreadBranchesOutput = PaginationInfo & {
  branches: BranchThreadOutput[];
};

export type ThreadBranchHistoryOutput = {
  history: Array<{
    thread: StorageThreadType;
    branch: PublicThreadBranchMetadata | null;
  }>;
};

/**
 * Metadata stored on cloned threads to track their origin
 */
export type ThreadCloneMetadata = {
  /** ID of the thread this was cloned from */
  sourceThreadId: string;
  /** Timestamp when the clone was created */
  clonedAt: Date;
  /** ID of the last message included in the clone (if messages were copied) */
  lastMessageId?: string;
};

/**
 * Input options for cloning a thread
 */
export type StorageCloneThreadInput = {
  /** ID of the thread to clone */
  sourceThreadId: string;
  /** ID for the new cloned thread (if not provided, a random UUID will be generated) */
  newThreadId?: string;
  /** Resource ID for the new thread (defaults to source thread's resourceId) */
  resourceId?: string;
  /** Title for the new cloned thread */
  title?: string;
  /** Additional metadata to merge with clone metadata */
  metadata?: Record<string, unknown>;
  /** Options for filtering which messages to include */
  options?: {
    /** Maximum number of messages to copy (from most recent) */
    messageLimit?: number;
    /**
     * With observational memory, `Memory` copies only the messages after the observations (the ones
     * still in the context window) instead of every message. Can't be combined with `messageLimit`
     * or `messageFilter`.
     */
    contextWindowOnly?: boolean;
    /** Filter messages by date range or specific IDs */
    messageFilter?: {
      /** Only include messages created on or after this date */
      startDate?: Date;
      /** Only include messages created on or before this date */
      endDate?: Date;
      /** Only include messages with these specific IDs */
      messageIds?: string[];
    };
  };
};

/**
 * Output from copying a thread. Message payloads are copied inside the store and
 * never returned; only the id mapping is produced.
 */
export type StorageCopyThreadOutput = {
  /** The newly created thread */
  thread: StorageThreadType;
  /** Map from source message IDs to copied message IDs (used for OM remapping) */
  messageIdMap?: Record<string, string>;
};

/**
 * Output from cloning a thread
 */
export type StorageCloneThreadOutput = StorageCopyThreadOutput & {
  /** The messages that were copied to the new thread */
  clonedMessages: MastraDBMessage[];
};

export type StorageResourceType = {
  id: string;
  workingMemory?: string;
  metadata?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
};

export type StorageMessageType = {
  id: string;
  thread_id: string;
  content: string;
  role: string;
  type: string;
  createdAt: Date;
  resourceId: string | null;
};

export interface StorageOrderBy<TField extends ThreadOrderBy = ThreadOrderBy> {
  field?: TField;
  direction?: ThreadSortDirection;
}

export interface ThreadSortOptions {
  orderBy?: ThreadOrderBy;
  sortDirection?: ThreadSortDirection;
}

export type ThreadOrderBy = 'createdAt' | 'updatedAt';

export type ThreadSortDirection = 'ASC' | 'DESC';

// Agent Storage Types

/**
 * Per-tool configuration stored in agent snapshots.
 * Allows overriding the tool description for this specific agent.
 */
export interface StorageToolConfig {
  /** Custom description override for this tool in this agent context */
  description?: string;
  /** Conditional rules for when this tool should be available */
  rules?: RuleGroup;
}

/**
 * Per-MCP-client tool configuration stored in agent snapshots.
 * Specifies which tools from an MCP client are enabled and their overrides.
 * An empty `tools` map (`{}`) includes all tools from the MCP client/server.
 * When `tools` is omitted, no tools are included.
 */
export interface StorageMCPClientToolsConfig {
  /** `{}` includes all tools from the source; when omitted, no tools are included. */
  tools?: Record<string, StorageToolConfig>;
}

/**
 * One pinned connection on a tool provider config (per-agent snapshot).
 * Adapter-native `connectionId` is the join key into the
 * `mastra_tool_provider_connections` storage table.
 */
export interface StorageToolProviderConfigConnection {
  kind: 'author' | 'invoker' | 'platform';
  connectionId: string;
  toolkit: string;
  label?: string;
  scope?: StorageToolProviderConnectionScope;
}

/**
 * Per-tool metadata (toolkit + optional description override) for a tool
 * provider's selected tools.
 */
export interface StorageToolProviderToolMeta {
  toolkit?: string;
  description?: string;
}

/**
 * Stored shape for one tool provider's configuration on one agent.
 * Keyed by tool slug for `tools` and by toolkit slug for `connections`.
 */
export interface StorageToolProviderConfig {
  tools: Record<string, StorageToolProviderToolMeta>;
  connections: Record<string, StorageToolProviderConfigConnection[]>;
}

/**
 * Scorer reference with optional sampling configuration
 */
export interface StorageScorerConfig {
  /** Custom description override for this scorer in this agent context */
  description?: string;
  /** Sampling configuration for this scorer */
  sampling?: ScoringSamplingConfig;
  /** Conditional rules for when this scorer should be active */
  rules?: RuleGroup;
}

/**
 * Model configuration stored in agent snapshots.
 */
export interface StorageModelConfig {
  /** Model provider (e.g., 'openai', 'anthropic') */
  provider: string;
  /** Model name (e.g., 'gpt-4o', 'claude-3-opus') */
  name: string;
  /** Temperature for generation */
  temperature?: number;
  /** Top-p sampling parameter */
  topP?: number;
  /** Frequency penalty */
  frequencyPenalty?: number;
  /** Presence penalty */
  presencePenalty?: number;
  /** Maximum completion tokens */
  maxCompletionTokens?: number;
  /** Additional provider-specific options */
  [key: string]: unknown;
}

/** Serializable model fallback entry stored in agent snapshots. */
export interface StorageModelListEntry {
  id: string;
  provider: string;
  modelId: string;
  enabled: boolean;
  maxRetries: number;
}

/**
 * Default options stored in agent snapshots.
 * Based on AgentExecutionOptionsBase but omitting non-serializable properties.
 *
 * Non-serializable properties that are omitted:
 * - Callbacks (onStepFinish, onFinish, onChunk, onError, onAbort, prepareStep)
 * - Runtime objects (requestContext, abortSignal, tracingContext)
 * - Functions and processor instances (inputProcessors, outputProcessors, clientTools, scorers)
 * - Tools/toolsets (contain functions, stored separately as references)
 * - Complex types (context, memory, instructions, system, stopWhen)
 */
export type StorageDefaultOptions = Omit<
  AgentExecutionOptionsBase<any>,
  // Callback functions
  | 'onStepFinish'
  | 'onFinish'
  | 'onChunk'
  | 'onError'
  | 'onAbort'
  | 'prepareStep'
  // Runtime objects
  | 'abortSignal'
  | 'requestContext'
  | 'tracingContext'
  // Functions and processor instances
  | 'inputProcessors'
  | 'outputProcessors'
  | 'clientTools'
  | 'scorers'
  | 'toolsets'
  // Complex types
  | 'context' // ModelMessage includes complex content types (images, files)
  | 'memory' // AgentMemoryOption might contain runtime memory instances
  | 'instructions' // SystemMessage can be arrays or complex message objects
  | 'system' // SystemMessage can be arrays or complex message objects
  | 'stopWhen' // StopCondition is a complex union type from AI SDK
  | 'providerOptions' // ProviderOptions includes provider-specific types from external packages
  | 'requireToolApproval' // can be a function at runtime; stored options must be serializable
> & {
  /**
   * Stored agents only support a boolean here. Function-based approval policies are runtime-only
   * and cannot be serialized, so they are intentionally excluded from stored default options.
   */
  requireToolApproval?: boolean;
};

/**
 * A conditional variant: a value paired with an optional RuleGroup.
 * When rules are present, the value is only used if rules evaluate to true against the request context.
 * When rules are absent, the variant acts as the default/fallback.
 */
export interface StorageConditionalVariant<T> {
  value: T;
  rules?: RuleGroup;
}

/**
 * A field that can be either a static value or an array of conditional variants.
 * When an array of variants, all matching variants accumulate:
 * arrays are concatenated and objects are shallow-merged.
 * A variant with no rules always matches (acts as the default/base).
 */
export type StorageConditionalField<T> = T | StorageConditionalVariant<T>[];

/**
 * Serializable subset of `AgentDurableOption` that can be persisted on a stored
 * agent version snapshot. `cache` and `pubsub` are live runtime objects and are
 * intentionally excluded — they are inherited from the Mastra instance at
 * hydration time. This controls resumable streams, not durable execution.
 */
export type StorageDurableConfig =
  | boolean
  | {
      /** Auto-cleanup timer for durable stream state (ms). `0` disables cleanup. */
      cleanupTimeoutMs?: number;
    };

/**
 * Agent version snapshot type containing ALL agent configuration fields.
 * These fields live exclusively in version snapshot rows, not on the agent record.
 */
export interface StorageAgentSnapshotType {
  /** Display name of the agent */
  name: string;
  /** Purpose description */
  description?: string;
  /** System instructions/prompt — plain string for backward compatibility, or array of instruction blocks */
  instructions: string | AgentInstructionBlock[];
  /** Model configuration (provider, name, etc.) — static or conditional on request context */
  model: StorageConditionalField<StorageModelConfig>;
  /** Ordered model fallback list owned by Studio for opted-in code agents. */
  modelList?: StorageModelListEntry[];
  /** Tool keys with optional per-tool config — static or conditional on request context */
  tools?: StorageConditionalField<Record<string, StorageToolConfig>>;
  /** Default options for generate/stream calls — static or conditional on request context */
  defaultOptions?: StorageConditionalField<StorageDefaultOptions>;
  /** Workflow keys with optional per-workflow config — static or conditional on request context */
  workflows?: StorageConditionalField<Record<string, StorageToolConfig>>;
  /** Agent keys with optional per-agent config — static or conditional on request context */
  agents?: StorageConditionalField<Record<string, StorageToolConfig>>;
  /**
   * Map of tool provider IDs to their tool configurations.
   * Keys are provider IDs (e.g., "composio"), values configure which tools from that provider to include.
   * Static or conditional on request context.
   */
  integrationTools?: StorageConditionalField<Record<string, StorageMCPClientToolsConfig>>;
  /**
   * Tool provider configs keyed by provider id (e.g. `'composio'`).
   * Each config selects tool slugs and pins per-toolkit connections.
   * Static or conditional on request context.
   */
  toolProviders?: StorageConditionalField<Record<string, StorageToolProviderConfig>>;
  /** Processor graph for input processing — static or conditional on request context */
  inputProcessors?: StorageConditionalField<StoredProcessorGraph>;
  /** Processor graph for output processing — static or conditional on request context */
  outputProcessors?: StorageConditionalField<StoredProcessorGraph>;
  /** Memory reference (registered memory id) or inline config — static or conditional on request context */
  memory?: StorageConditionalField<StorageMemoryRef>;
  /** Scorer keys with optional sampling config — static or conditional on request context */
  scorers?: StorageConditionalField<Record<string, StorageScorerConfig>>;
  /** Map of stored MCP client IDs to their tool configurations — static or conditional on request context */
  mcpClients?: StorageConditionalField<Record<string, StorageMCPClientToolsConfig>>;
  /** Workspace reference — ID of a stored workspace or inline config — static or conditional on request context */
  workspace?: StorageConditionalField<StorageWorkspaceRef>;
  /** Browser reference — inline browser config — static or conditional on request context */
  browser?: StorageConditionalField<StorageBrowserRef>;
  /** Skill entity IDs with optional per-skill overrides — static or conditional on request context */
  skills?: StorageConditionalField<Record<string, StorageSkillConfig>>;
  /** Skill format for system message injection (default: 'xml') */
  skillsFormat?: 'xml' | 'json' | 'markdown';
  /**
   * Opt the hydrated agent into durable execution. Serializable subset of
   * `AgentDurableOption` — `cache`/`pubsub` are live objects and stay code-level.
   * Not conditional: durability is decided at registration time, not per request.
   */
  durable?: StorageDurableConfig;
  /** JSON Schema for validating request context values. Stored as JSON Schema since Zod is not serializable. */
  requestContextSchema?: Record<string, unknown>;
}

/**
 * Thin agent record type containing only metadata fields.
 * All configuration lives in version snapshots (StorageAgentSnapshotType).
 */
/**
 * Visibility of a stored agent.
 * - `private`: only the owner (or admins) can read the record.
 * - `public`: any authenticated caller with `agents:read` can read the record.
 */
export type StorageVisibility = 'private' | 'public';

export const STORAGE_VISIBILITY_VALUES = ['private', 'public'] as const satisfies readonly StorageVisibility[];

export interface StorageAgentType {
  /** Unique, immutable identifier */
  id: string;
  /** Agent status: 'draft' on creation, 'published' when a version is activated */
  status: 'draft' | 'published' | 'archived';
  /** FK to agent_versions.id - the currently active version */
  activeVersionId?: string;
  /** Author identifier for multi-tenant filtering */
  authorId?: string;
  /**
   * Visibility of the stored agent. `private` limits access to the owner / admins;
   * `public` allows any authenticated caller with `agents:read` to read.
   * May be undefined for legacy records created before visibility was introduced.
   */
  visibility?: StorageVisibility;
  /** Additional metadata for the agent */
  metadata?: Record<string, unknown>;
  /**
   * Denormalized count of favorites on this agent. Maintained by the favorites
   * storage domain. Optional; treat undefined as 0 for legacy rows.
   */
  favoriteCount?: number;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Resolved agent type that combines the thin agent record with version snapshot config.
 * Returned by getAgentByIdResolved and listAgentsResolved.
 */
export type StorageResolvedAgentType = StorageAgentType &
  StorageAgentSnapshotType & {
    /** The version ID that was resolved (populated by resolveEntity) */
    resolvedVersionId?: string;
  };

/**
 * Input for creating a new agent. Flat union of thin record fields
 * and initial configuration (used to create version 1).
 */
export type StorageCreateAgentInput = {
  /** Unique identifier for the agent */
  id: string;
  /** Author identifier for multi-tenant filtering */
  authorId?: string;
  /** Visibility of the stored agent (defaults to 'private' when an authorId is set) */
  visibility?: StorageVisibility;
  /** Additional metadata for the agent */
  metadata?: Record<string, unknown>;
} & StorageAgentSnapshotType;

/**
 * Input for updating an agent. Includes metadata-level fields and optional config fields.
 * The handler layer separates these into agent-record updates vs new-version creation.
 *
 * Memory can be set to `null` to explicitly disable/remove memory from the agent.
 */
export type StorageUpdateAgentInput = {
  id: string;
  /** Author identifier for multi-tenant filtering */
  authorId?: string;
  /** Visibility of the stored agent */
  visibility?: StorageVisibility;
  /** Additional metadata for the agent */
  metadata?: Record<string, unknown>;
  /** FK to agent_versions.id - the currently active version */
  activeVersionId?: string;
  /** Agent status: 'draft' or 'published' */
  status?: 'draft' | 'published' | 'archived';
} & Partial<Omit<StorageAgentSnapshotType, 'memory' | 'browser'>> & {
    /** Memory configuration object (static or conditional), or null to disable memory */
    memory?: StorageConditionalField<StorageMemoryRef> | null;
    /** Browser configuration (inline ref), or null to disable browser */
    browser?: StorageConditionalField<StorageBrowserRef> | null;
  };

export type StorageListAgentsInput = {
  /**
   * Number of items per page, or `false` to fetch all records without pagination limit.
   * Defaults to 100 if not specified.
   */
  perPage?: number | false;
  /**
   * Zero-indexed page number for pagination.
   * Defaults to 0 if not specified.
   */
  page?: number;
  orderBy?: StorageOrderBy;
  /**
   * Filter agents by author identifier (indexed for fast lookups).
   * Only agents with matching authorId will be returned.
   */
  authorId?: string;
  /**
   * Filter agents by visibility (exact match).
   */
  visibility?: StorageVisibility;
  /**
   * Filter agents by metadata key-value pairs.
   * All specified key-value pairs must match (AND logic).
   */
  metadata?: Record<string, unknown>;
  /**
   * Filter agents by status.
   * Defaults to 'published' if not specified.
   */
  status?: 'draft' | 'published' | 'archived';
  /**
   * Resolve each listed agent with its latest version, whatever its status, instead of the version
   * it resolves with by default (its active one). `status` still filters the rows alone.
   * Defaults to false; `status: 'draft'` resolves with the latest version too.
   * Honoured by `listResolved`.
   */
  resolveLatest?: boolean;
  /**
   * Restrict results to this set of agent IDs. Used by the favorites feature
   * to fetch a specific subset of favorited agents. When provided as an
   * empty array, the result is empty.
   */
  entityIds?: string[];
  /**
   * When set, agents favorited by this user are returned first, ordered
   * by `(is_favorited DESC, <existing orderBy>, id ASC)` over the full
   * candidate set before pagination. Implementations that don't support
   * favorited-first sort treat this as undefined.
   */
  pinFavoritedFor?: string;
  /**
   * When true, only agents favorited by `pinFavoritedFor` are returned.
   * Requires `pinFavoritedFor` to be set. SQL backends collapse this into
   * the same JOIN used for favorited-first sort.
   */
  favoritedOnly?: boolean;
};

export type StorageListAgentsOutput = PaginationInfo & {
  agents: StorageAgentType[];
};

export type StorageListAgentsResolvedOutput = PaginationInfo & {
  agents: StorageResolvedAgentType[];
};

// ============================================
// Prompt Block Storage Types
// ============================================

/** Instruction block discriminated union, stored in agent snapshots */
export type AgentInstructionBlock =
  | { type: 'text'; content: string }
  | { type: 'prompt_block_ref'; id: string; rules?: RuleGroup }
  | { type: 'prompt_block'; content: string; rules?: RuleGroup };

/** Condition operators for rule evaluation */
export type ConditionOperator =
  | 'equals'
  | 'not_equals'
  | 'contains'
  | 'not_contains'
  | 'greater_than'
  | 'less_than'
  | 'greater_than_or_equal'
  | 'less_than_or_equal'
  | 'in'
  | 'not_in'
  | 'exists'
  | 'not_exists'
  | ArrayConditionOperator;

/**
 * Operators that test each element of an array field against an {@link ElementRuleGroup}:
 * `some` passes when at least one element matches, `every` when all of them do.
 */
export type ArrayConditionOperator = 'some' | 'every';

/**
 * The conditions `some` and `every` test each array element against. Fields are paths inside the
 * element; an empty field is the element itself. Element rules don't use `some` or `every`.
 */
export interface ElementRuleGroup {
  operator: 'AND' | 'OR';
  conditions: ElementRule[];
}

/** A condition on one array element: any operator but `some` and `every`. */
export interface ElementRule {
  field: string;
  operator: Exclude<ConditionOperator, ArrayConditionOperator>;
  value?: unknown;
}

/**
 * Leaf rule: evaluates a single condition against a context field. For `some` and `every`, `value`
 * is an {@link ElementRuleGroup}.
 */
export interface Rule {
  field: string;
  operator: ConditionOperator;
  value?: unknown;
}

/**
 * Rule group with a fixed nesting depth of 3 levels.
 * Depth is capped to keep TypeScript and Zod/JSON-Schema types aligned
 * (recursive types cause infinite-depth issues in JSON Schema generation).
 *
 * Innermost groups (depth 2) may only contain leaf Rules.
 * Mid-level groups (depth 1) may contain Rules or depth-2 groups.
 * Top-level groups (depth 0, exported as `RuleGroup`) may contain Rules or depth-1 groups.
 */
export interface RuleGroupDepth2 {
  operator: 'AND' | 'OR';
  conditions: Rule[];
}

export interface RuleGroupDepth1 {
  operator: 'AND' | 'OR';
  conditions: (Rule | RuleGroupDepth2)[];
}

export interface RuleGroup {
  operator: 'AND' | 'OR';
  conditions: (Rule | RuleGroupDepth1)[];
}

// ============================================================================
// Stored Processor Graph Types
// ============================================================================

/**
 * A single processor step in a stored processor graph.
 * Each step references a ProcessorProvider by ID and stores its configuration.
 */
export interface ProcessorGraphStep {
  /** Unique ID for this step within the graph */
  id: string;
  /** The ProcessorProvider ID that created this processor */
  providerId: string;
  /** Configuration matching the provider's configSchema, validated at creation time */
  config: Record<string, unknown>;
  /** Which processor phases to enable (subset of the provider's availablePhases) */
  enabledPhases: ProcessorPhase[];
}

/**
 * Processor graph entry and condition types with a fixed nesting depth of 3 levels.
 * Depth is capped to keep TypeScript and Zod/JSON-Schema types aligned
 * (recursive types cause infinite-depth issues in JSON Schema generation).
 *
 * Innermost entries (depth 3) may only be step entries.
 * Mid-level entries (depth 2) may contain step, parallel, or conditional — children limited to depth 3.
 * Top-level entries (depth 1, exported as `ProcessorGraphEntry`) may contain step, parallel, or conditional — children limited to depth 2.
 */

/** Depth 3 (leaf): only step entries allowed */
export type ProcessorGraphEntryDepth3 = { type: 'step'; step: ProcessorGraphStep };

/** Condition at depth 2 — children are depth 3 entries */
export interface ProcessorGraphConditionDepth2 {
  steps: ProcessorGraphEntryDepth3[];
  rules?: RuleGroup;
}

/** Depth 2: step, parallel, and conditional — children limited to depth 3 */
export type ProcessorGraphEntryDepth2 =
  | { type: 'step'; step: ProcessorGraphStep }
  | { type: 'parallel'; branches: ProcessorGraphEntryDepth3[][] }
  | { type: 'conditional'; conditions: ProcessorGraphConditionDepth2[] };

/** Condition at depth 1 — children are depth 2 entries */
export interface ProcessorGraphCondition {
  /** The steps to execute if this condition's rules match */
  steps: ProcessorGraphEntryDepth2[];
  /** Rules to evaluate against the previous step's output. If absent, this is the default branch. */
  rules?: RuleGroup;
}

/** Depth 1 (top-level): step, parallel, and conditional — children limited to depth 2 */
export type ProcessorGraphEntry =
  | { type: 'step'; step: ProcessorGraphStep }
  | { type: 'parallel'; branches: ProcessorGraphEntryDepth2[][] }
  | { type: 'conditional'; conditions: ProcessorGraphCondition[] };

/**
 * A stored processor graph representing a pipeline of processors.
 * The entries are ordered: sequential flow is array order, with parallel/conditional branching.
 */
export interface StoredProcessorGraph {
  steps: ProcessorGraphEntry[];
}

/**
 * Thin prompt block record (metadata only).
 * All configuration lives in version snapshots (StoragePromptBlockSnapshotType).
 */
export interface StoragePromptBlockType {
  /** Unique identifier */
  id: string;
  /** Block status: 'draft' on creation, 'published' when a version is activated */
  status: 'draft' | 'published' | 'archived';
  /** FK to prompt_block_versions.id — the currently active version */
  activeVersionId?: string;
  /** Author identifier for multi-tenant filtering */
  authorId?: string;
  /** Additional metadata */
  metadata?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Prompt block version snapshot containing the content fields.
 * These fields live exclusively in version snapshot rows.
 */
export interface StoragePromptBlockSnapshotType {
  /** Display name of the prompt block */
  name: string;
  /** Purpose description */
  description?: string;
  /** Template content with {{variable}} interpolation */
  content: string;
  /** Rules for conditional inclusion */
  rules?: RuleGroup;
  /** JSON Schema for validating request context values. Defines available variables for {{variableName}} interpolation and conditions. */
  requestContextSchema?: Record<string, unknown>;
}

/** Resolved prompt block: thin record merged with active version snapshot */
export type StorageResolvedPromptBlockType = StoragePromptBlockType &
  StoragePromptBlockSnapshotType & {
    resolvedVersionId?: string;
  };

/** Input for creating a new prompt block */
export type StorageCreatePromptBlockInput = {
  /** Unique identifier for the prompt block */
  id: string;
  /** Author identifier for multi-tenant filtering */
  authorId?: string;
  /** Additional metadata */
  metadata?: Record<string, unknown>;
} & StoragePromptBlockSnapshotType;

/** Input for updating a prompt block */
export type StorageUpdatePromptBlockInput = {
  id: string;
  /** Author identifier for multi-tenant filtering */
  authorId?: string;
  /** Additional metadata */
  metadata?: Record<string, unknown>;
  /** FK to prompt_block_versions.id — the currently active version */
  activeVersionId?: string;
  /** Block status */
  status?: 'draft' | 'published' | 'archived';
} & Partial<StoragePromptBlockSnapshotType>;

export type StorageListPromptBlocksInput = {
  /**
   * Number of items per page, or `false` to fetch all records without pagination limit.
   * Defaults to 100 if not specified.
   */
  perPage?: number | false;
  /**
   * Zero-indexed page number for pagination.
   * Defaults to 0 if not specified.
   */
  page?: number;
  orderBy?: StorageOrderBy;
  /**
   * Filter prompt blocks by author identifier.
   */
  authorId?: string;
  /**
   * Filter prompt blocks by metadata key-value pairs.
   * All specified key-value pairs must match (AND logic).
   */
  metadata?: Record<string, unknown>;
  /**
   * Filter prompt blocks by status.
   * Defaults to 'published' if not specified.
   */
  status?: 'draft' | 'published' | 'archived';
};

/** Paginated list output for thin prompt block records */
export type StorageListPromptBlocksOutput = PaginationInfo & {
  promptBlocks: StoragePromptBlockType[];
};

/** Paginated list output for resolved prompt blocks */
export type StorageListPromptBlocksResolvedOutput = PaginationInfo & {
  promptBlocks: StorageResolvedPromptBlockType[];
};

// ============================================
// Stored Scorer Types
// ============================================

/**
 * Scorer type discriminator.
 * - 'llm-judge': Custom LLM-as-judge scorer with user-provided instructions
 * - Preset types: Built-in scorers from @mastra/evals (e.g., 'bias', 'toxicity', 'faithfulness')
 */
export type StoredScorerType =
  | 'llm-judge'
  | 'answer-relevancy'
  | 'answer-similarity'
  | 'bias'
  | 'context-precision'
  | 'context-relevance'
  | 'faithfulness'
  | 'hallucination'
  | 'noise-sensitivity'
  | 'prompt-alignment'
  | 'tool-call-accuracy'
  | 'toxicity';

/**
 * Stored scorer version snapshot containing ALL scorer configuration fields.
 * These fields live exclusively in version snapshot rows, not on the scorer record.
 */
export interface StorageScorerDefinitionSnapshotType {
  /** Display name of the scorer */
  name: string;
  /** Purpose description */
  description?: string;
  /** Scorer type — determines how the scorer is instantiated at runtime */
  type: StoredScorerType;
  /** Model configuration — used for LLM judge; for presets, overrides the default model */
  model?: StorageModelConfig;
  /** System instructions for the judge LLM (used when type === 'llm-judge') */
  instructions?: string;
  /** Score range configuration (used when type === 'llm-judge') */
  scoreRange?: {
    /** Minimum score value (default: 0) */
    min?: number;
    /** Maximum score value (default: 1) */
    max?: number;
  };
  /** Serializable config options for preset scorers (e.g., { scale: 10, context: [...] }) */
  presetConfig?: Record<string, unknown>;
  /** Default sampling configuration */
  defaultSampling?: ScoringSamplingConfig;
}

/**
 * Thin stored scorer record type containing only metadata fields.
 * All configuration lives in version snapshots (StorageScorerDefinitionSnapshotType).
 */
export interface StorageScorerDefinitionType {
  /** Unique, immutable identifier */
  id: string;
  /** Scorer status: 'draft' on creation, 'published' when a version is activated */
  status: 'draft' | 'published' | 'archived';
  /** FK to scorer_definition_versions.id - the currently active version */
  activeVersionId?: string;
  /** Author identifier for multi-tenant filtering */
  authorId?: string;
  /** Organization identifier for multi-tenant scoping */
  organizationId?: string;
  /** Project identifier for multi-tenant scoping */
  projectId?: string;
  /** Additional metadata for the scorer */
  metadata?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Resolved stored scorer type that combines the thin record with version snapshot config.
 * Returned by getScorerDefinitionByIdResolved and listScorerDefinitionsResolved.
 */
export type StorageResolvedScorerDefinitionType = StorageScorerDefinitionType &
  StorageScorerDefinitionSnapshotType & {
    /** The version ID that was resolved (populated by resolveEntity) */
    resolvedVersionId?: string;
  };

/**
 * Input for creating a new stored scorer. Flat union of thin record fields
 * and initial configuration (used to create version 1).
 */
export type StorageCreateScorerDefinitionInput = {
  /** Unique identifier for the scorer */
  id: string;
  /** Author identifier for multi-tenant filtering */
  authorId?: string;
  /** Organization identifier for multi-tenant scoping */
  organizationId?: string;
  /** Project identifier for multi-tenant scoping */
  projectId?: string;
  /** Additional metadata for the scorer */
  metadata?: Record<string, unknown>;
} & StorageScorerDefinitionSnapshotType;

/**
 * Input for updating a stored scorer. Includes metadata-level fields and optional config fields.
 * The handler layer separates these into record updates vs new-version creation.
 */
export type StorageUpdateScorerDefinitionInput = {
  id: string;
  /** Author identifier for multi-tenant filtering */
  authorId?: string;
  /** Additional metadata for the scorer */
  metadata?: Record<string, unknown>;
  /** FK to scorer_definition_versions.id - the currently active version */
  activeVersionId?: string;
  /** Scorer status */
  status?: 'draft' | 'published' | 'archived';
} & Partial<StorageScorerDefinitionSnapshotType>;

export type StorageListScorerDefinitionsInput = {
  /**
   * Number of items per page, or `false` to fetch all records without pagination limit.
   * Defaults to 100 if not specified.
   */
  perPage?: number | false;
  /**
   * Zero-indexed page number for pagination.
   * Defaults to 0 if not specified.
   */
  page?: number;
  orderBy?: StorageOrderBy;
  /**
   * Filter scorers by author identifier.
   */
  authorId?: string;
  /**
   * Filter scorers by organization identifier (multi-tenant scoping).
   */
  organizationId?: string;
  /**
   * Filter scorers by project identifier (multi-tenant scoping).
   */
  projectId?: string;
  /**
   * Filter scorers by metadata key-value pairs.
   * All specified key-value pairs must match (AND logic).
   */
  metadata?: Record<string, unknown>;
  /**
   * Filter scorers by status.
   * Defaults to 'published' if not specified.
   */
  status?: 'draft' | 'published' | 'archived';
};

/** Paginated list output for thin stored scorer records */
export type StorageListScorerDefinitionsOutput = PaginationInfo & {
  scorerDefinitions: StorageScorerDefinitionType[];
};

/** Paginated list output for resolved stored scorers */
export type StorageListScorerDefinitionsResolvedOutput = PaginationInfo & {
  scorerDefinitions: StorageResolvedScorerDefinitionType[];
};

// Basic Index Management Types
export interface CreateIndexOptions {
  name: string;
  table: string;
  columns: string[];
  unique?: boolean;
  concurrent?: boolean;
  /**
   * SQL WHERE clause for creating partial indexes.
   * @internal Reserved for internal use only. Callers must pre-validate this value.
   * DDL statements cannot use parameterized queries for WHERE clauses, so this value
   * is concatenated directly into the SQL. Any user-facing usage must validate input.
   */
  where?: string;
  method?: 'btree' | 'hash' | 'gin' | 'gist' | 'spgist' | 'brin';
  opclass?: string; // Operator class for GIN/GIST indexes
  storage?: Record<string, any>; // Storage parameters
  tablespace?: string; // Tablespace name
}

export interface IndexInfo {
  name: string;
  table: string;
  columns: string[];
  unique: boolean;
  size: string;
  definition: string;
}

export interface StorageIndexStats extends IndexInfo {
  scans: number; // Number of index scans
  tuples_read: number; // Number of tuples read
  tuples_fetched: number; // Number of tuples fetched
  last_used?: Date; // Last time index was used
  method?: string; // Index method (btree, hash, etc)
}

// ============================================
// Observational Memory Types
// ============================================

/**
 * Scope of observational memory
 */
export type ObservationalMemoryScope = 'thread' | 'resource';

/**
 * How the observational memory record was created
 */
export type ObservationalMemoryOriginType = 'initial' | 'reflection';

/**
 * A chunk of buffered observations from a single observation cycle.
 * Multiple chunks can accumulate before being activated together.
 */
export interface BufferedObservationChunk {
  /** Unique identifier for this chunk */
  id: string;
  /** Cycle ID for linking to UI buffering markers */
  cycleId: string;
  /** The observation text content */
  observations: string;
  /** Token count of this chunk's observations */
  tokenCount: number;
  /** Message IDs that were observed in this chunk */
  messageIds: string[];
  /** Token count of the messages that were observed (for activation calculation) */
  messageTokens: number;
  /** When the messages were last observed */
  lastObservedAt: Date;
  /** When this chunk was created */
  createdAt: Date;
  /** Optional suggested continuation from the observer */
  suggestedContinuation?: string;
  /** Optional current task context */
  currentTask?: string;
  /** Optional thread title from observer output */
  threadTitle?: string;
  /** Values extracted during this buffered observation cycle. */
  extractedValues?: Record<string, unknown>;
  /** Extractor failures from this buffered observation cycle. */
  extractionFailures?: Array<{ slug: string; error: string }>;
}

/**
 * Input for creating a new buffered observation chunk.
 */
export interface BufferedObservationChunkInput {
  /** Cycle ID for linking to UI buffering markers */
  cycleId: string;
  /** The observation text content */
  observations: string;
  /** Token count of this chunk's observations */
  tokenCount: number;
  /** Message IDs that were observed in this chunk */
  messageIds: string[];
  /** Token count of the messages that were observed (for activation calculation) */
  messageTokens: number;
  /** When the messages were observed */
  lastObservedAt: Date;
  /** Optional suggested continuation from the observer */
  suggestedContinuation?: string;
  /** Optional current task context */
  currentTask?: string;
  /** Optional thread title from observer output */
  threadTitle?: string;
  /** Values extracted during this buffered observation cycle. */
  extractedValues?: Record<string, unknown>;
  /** Extractor failures from this buffered observation cycle. */
  extractionFailures?: Array<{ slug: string; error: string }>;
}

/**
 * Core database record for observational memory
 *
 * For resource scope: One active record per resource, containing observations from ALL threads.
 * For thread scope: One record per thread.
 *
 * Derived values (not stored, computed at runtime):
 * - reflectionCount: count records with originType: 'reflection'
 * - lastReflectionAt: createdAt of most recent reflection record
 * - previousGeneration: record with next-oldest createdAt
 */

/** Options for filtering observational memory history queries. */
export interface ObservationalMemoryHistoryOptions {
  /** Only return records created at or after this date */
  from?: Date;
  /** Only return records created at or before this date */
  to?: Date;
  /** Number of records to skip after filtering and ordering (for pagination) */
  offset?: number;
  /** Match the literal canonical `<observation-group id="..."` prefix in active or buffered observations. */
  groupId?: string;
  /** Only return generations strictly before this generation count. */
  beforeGeneration?: number;
  /** Only return generations strictly after this generation count. */
  afterGeneration?: number;
  /** Generation ordering. Defaults to DESC (newest first). */
  sortDirection?: 'ASC' | 'DESC';
  /** Only return the record with this ID, if it belongs to the requested thread or resource. */
  recordId?: string;
}

export interface ObservationalMemoryRecord {
  // Identity
  /** Unique record ID */
  id: string;
  /** Memory scope - thread or resource */
  scope: ObservationalMemoryScope;
  /** Thread ID (null for resource scope) */
  threadId: string | null;
  /** Resource ID (always present) */
  resourceId: string;

  // Timestamps (top-level for easy querying)
  /** When this record was created */
  createdAt: Date;
  /** When this record was last updated */
  updatedAt: Date;
  /**
   * Single cursor for message loading - when we last observed ANY thread for this resource.
   * Undefined means no observations have been made yet (all messages are "unobserved").
   */
  lastObservedAt?: Date;

  // Generation tracking
  /** How this record was created */
  originType: ObservationalMemoryOriginType;
  /** Generation counter - incremented each time a reflection creates a new record */
  generationCount: number;
  /**
   * Liveness marker. `null`/absent means this record is live (it is the head for its
   * thread or resource). When a reflection creates the next generation, this record's
   * `supersededBy` is set to the successor's id in the same atomic step, and it is never
   * cleared. A superseded record is frozen: lifecycle writes aimed at it are redirected
   * to the head or rejected, never applied to it.
   */
  supersededBy?: string | null;

  // Observation content
  /**
   * Currently active observations.
   * For resource scope: Contains <thread id="...">...</thread> sections for attribution.
   * For thread scope: Plain observation text.
   */
  activeObservations: string;
  /**
   * Array of buffered observation chunks waiting to be activated.
   * Each chunk represents observations from a single observation cycle.
   * Multiple chunks can accumulate before being activated together.
   */
  bufferedObservationChunks?: BufferedObservationChunk[];
  /**
   * @deprecated Use bufferedObservationChunks instead. Legacy field for backwards compatibility.
   * Observations waiting to be activated (async buffering)
   */
  bufferedObservations?: string;
  /**
   * @deprecated Use bufferedObservationChunks instead. Legacy field for backwards compatibility.
   * Token count of buffered observations
   */
  bufferedObservationTokens?: number;
  /**
   * @deprecated Use bufferedObservationChunks instead. Legacy field for backwards compatibility.
   * Message IDs being processed in async buffering
   */
  bufferedMessageIds?: string[];
  /** Reflection waiting to be swapped in (async buffering) */
  bufferedReflection?: string;
  /** Token count of buffered reflection (post-compression output) */
  bufferedReflectionTokens?: number;
  /** Observation tokens that were fed into the reflector (pre-compression input) */
  bufferedReflectionInputTokens?: number;
  /**
   * The number of lines in activeObservations that were reflected on
   * when the buffered reflection was created. Used at activation time
   * to separate reflected vs unreflected observations.
   */
  reflectedObservationLineCount?: number;
  /**
   * Set to `true` only on the generation `swapBufferedReflectionToActive` creates when it checked,
   * in the same atomic step, that the stored `bufferedReflection` and
   * `reflectedObservationLineCount` were still the caller's snapshot. Never persisted; absent on
   * every other read and on records from adapters that do not make that check.
   */
  bufferedReflectionVerified?: boolean;

  /**
   * Message IDs observed in the current generation.
   * Used as a safeguard against re-observation if timestamp filtering fails.
   * Reset on reflection (new generation starts fresh).
   */
  observedMessageIds?: string[];

  /**
   * The timezone used when formatting dates for the Observer agent.
   * Stored for debugging and auditing observation dates.
   * Example: "America/Los_Angeles", "Europe/London"
   */
  observedTimezone?: string;

  // Token tracking
  /** Running total of all tokens observed */
  totalTokensObserved: number;
  /** Current size of active observations */
  observationTokenCount: number;
  /** Accumulated tokens from pending (unobserved) messages across sessions */
  pendingMessageTokens: number;

  // State flags
  /** Is a reflection currently in progress? */
  isReflecting: boolean;
  /** Is observation currently in progress? */
  isObserving: boolean;
  /** Is async observation buffering currently in progress? */
  isBufferingObservation: boolean;
  /** Is async reflection buffering currently in progress? */
  isBufferingReflection: boolean;
  /**
   * The pending message token count at which the last async observation buffer was triggered.
   * Used to determine when the next bufferTokens interval is crossed.
   * Persisted so new instances (created per request) can pick up where the last left off.
   */
  lastBufferedAtTokens: number;
  /**
   * Timestamp cursor for buffered messages.
   * Set to the max message timestamp (+1ms) of the last successfully buffered chunk.
   * Used to filter out already-buffered messages when starting the next buffer.
   * Reset on activation.
   */
  lastBufferedAtTime: Date | null;

  // Configuration
  /** Current configuration (stored as JSON) */
  config: Record<string, unknown>;

  // Extensible metadata (app-specific, optional)
  /** Optional metadata for app-specific extensions */
  metadata?: Record<string, unknown>;
}

/**
 * Input for creating a new observational memory record
 */
export interface CreateObservationalMemoryInput {
  threadId: string | null;
  resourceId: string;
  scope: ObservationalMemoryScope;
  config: Record<string, unknown>;
  /** The timezone used when formatting dates for the Observer agent (e.g., "America/Los_Angeles") */
  observedTimezone?: string;
}

/**
 * Input for updating active observations.
 * Uses cursor-based message tracking via lastObservedAt instead of message IDs.
 */
export interface UpdateActiveObservationsInput {
  id: string;
  observations: string;
  tokenCount: number;
  /** Timestamp when these observations were created (for cursor-based message loading) */
  lastObservedAt: Date;
  /**
   * IDs of messages that were observed in this cycle.
   * Stored in record metadata as a safeguard against re-observation on process restart.
   * These are appended to any existing IDs and pruned to only include IDs newer than lastObservedAt.
   */
  observedMessageIds?: string[];
  /**
   * The timezone used when formatting dates for the Observer agent.
   * Captured from Intl.DateTimeFormat().resolvedOptions().timeZone
   */
  observedTimezone?: string;
  /**
   * The `activeObservations` text this commit was composed from. When provided, the
   * write is applied only if the stored text still equals it exactly; otherwise nothing
   * is written and the result is `{ applied: false, reason: 'conflict' }`. When omitted,
   * the write is last-write-wins.
   */
  expectedActiveObservations?: string;
}

export type { UpdateActiveObservationsResult } from '@internal/core/memory';

/**
 * Input for updating buffered observations.
 * Used when async buffering is enabled via `bufferTokens` config.
 * Adds a new chunk to the bufferedObservationChunks array.
 */
export interface UpdateBufferedObservationsInput {
  id: string;
  /** The observation chunk to add to the buffer */
  chunk: BufferedObservationChunkInput;
  /** Timestamp cursor for the last buffered message boundary. Set to max message timestamp + 1ms. */
  lastBufferedAtTime?: Date;
}

export type { UpdateBufferedObservationsResult } from '@internal/core/memory';

/**
 * Input for swapping buffered observations to active.
 * Supports partial activation via `activationRatio`.
 */
export interface SwapBufferedToActiveInput {
  id: string;
  /**
   * Normalized ratio (0-1) controlling how much context to activate.
   * `1 - activationRatio` is the fraction of the threshold to keep as raw messages.
   * Target tokens to remove = `currentPendingTokens - messageTokensThreshold * (1 - activationRatio)`.
   * Chunks are selected by boundary, biased over the target (to ensure remaining context stays at or below the retention floor).
   *
   * Note: this is always a ratio. The caller resolves absolute `bufferActivation` values (> 1)
   * into the equivalent ratio before passing to the storage layer.
   */
  activationRatio: number;
  /**
   * The message token threshold (e.g., observation.messageTokens config value).
   * Used with `activationRatio` to compute the retention floor.
   */
  messageTokensThreshold: number;
  /**
   * Current total pending message tokens in the context window.
   * Used to compute how many tokens need to be removed to reach the retention floor.
   */
  currentPendingTokens: number;
  /**
   * When true, prefer removing more chunks (above `blockAfter`), while still respecting
   * the minimum remaining tokens safeguard (min(1000, retention floor)).
   */
  forceMaxActivation?: boolean;
  /**
   * Optional timestamp to use as lastObservedAt after swap.
   * If not provided, the adapter will use the lastObservedAt from the latest activated chunk.
   */
  lastObservedAt?: Date;
  /**
   * Refreshed buffered chunks with up-to-date messageTokens.
   * When provided, the storage layer uses these instead of the persisted chunks
   * for activation boundary selection, so stale token weights don't cause
   * over- or under-activation.
   */
  bufferedChunks?: BufferedObservationChunk[];
}

/**
 * Result from swapping buffered observations to active.
 * Contains info about what was activated for UI feedback.
 */
export interface SwapBufferedToActiveResult {
  /** Number of chunks that were activated */
  chunksActivated: number;
  /** Total message tokens from activated chunks (context cleared) */
  messageTokensActivated: number;
  /** Total observation tokens from activated chunks */
  observationTokensActivated: number;
  /** Total messages from activated chunks */
  messagesActivated: number;
  /** CycleIds of the activated chunks (for linking UI markers) */
  activatedCycleIds: string[];
  /** All message IDs from activated chunks (for removing from context) */
  activatedMessageIds: string[];
  /** Concatenated observations from activated chunks (for UI display) */
  observations?: string;
  /** Per-chunk breakdown for individual UI markers */
  perChunk?: Array<{
    cycleId: string;
    messageTokens: number;
    observationTokens: number;
    messageCount: number;
    observations: string;
  }>;
  /** Suggested continuation from the most recent activated chunk (if any) */
  suggestedContinuation?: string;
  /** Current task from the most recent activated chunk (if any) */
  currentTask?: string;
  /**
   * True when the target record was superseded by a newer generation. Nothing was
   * written and nothing was activated; the caller should re-read the head and retry.
   */
  retired?: boolean;
}

/**
 * Input for updating buffered reflection.
 * Used when async reflection buffering is enabled via `bufferTokens` config.
 */
export interface UpdateBufferedReflectionInput {
  id: string;
  reflection: string;
  /** Token count of the buffered reflection (post-compression output) */
  tokenCount: number;
  /** Observation tokens that were fed into the reflector (pre-compression input) */
  inputTokenCount: number;
  /**
   * The number of lines in activeObservations at the time of reflection.
   * Used at activation time to know which observations were already reflected on.
   */
  reflectedObservationLineCount: number;
}

/**
 * Input for swapping buffered reflection to active (creates new generation).
 * Uses the stored `reflectedObservationLineCount` to determine which observations
 * were already reflected on, replaces those with the buffered reflection,
 * and appends any unreflected observations that were added after the reflection started.
 */
export interface SwapBufferedReflectionToActiveInput {
  /**
   * The caller's snapshot. When it carries a `bufferedReflection`, the swap applies only if the
   * stored `bufferedReflection` and `reflectedObservationLineCount` still equal the snapshot's;
   * otherwise nothing is created and the stored record is returned. A generation created after
   * that check is returned with `bufferedReflectionVerified: true`.
   */
  currentRecord: ObservationalMemoryRecord;
  /**
   * Token count for the combined new activeObservations (bufferedReflection + unreflected).
   * Computed by the processor using its token counter before calling the adapter.
   */
  tokenCount: number;
  /**
   * Id for the new generation. When provided, the caller can tell whether its reflection
   * was applied: it was iff the returned record's id equals `newRecordId`. If
   * `currentRecord` was already superseded, nothing is created and the head is returned.
   */
  newRecordId?: string;
}

/**
 * Input for creating a reflection generation (creates a new record, archives the old one).
 *
 * The new generation is built from the **stored** state of `currentRecord.id`, not from the
 * snapshot: buffered observation chunks are moved to it (in order), and the cursor, buffering
 * markers, flags, and counters are carried over. If observations were appended to the stored
 * text after the snapshot was taken (activation), they are kept after the reflection. If the
 * stored text was rewritten in any other way, nothing is created and the stored record is
 * returned. If `currentRecord` was superseded, nothing is created and the head is returned.
 */
export interface CreateReflectionGenerationInput {
  currentRecord: ObservationalMemoryRecord;
  reflection: string;
  tokenCount: number;
  /**
   * Id for the new generation. When provided, the caller can tell whether its reflection
   * was applied: it was iff the returned record's id equals `newRecordId`.
   */
  newRecordId?: string;
}

/**
 * Input for updating the config of an existing observational memory record.
 * The provided config is deep-merged into the record's existing config.
 */
export interface UpdateObservationalMemoryConfigInput {
  id: string;
  config: Record<string, unknown>;
}

// ============================================
// MCP Client Storage Types
// ============================================

/**
 * Serializable MCP server transport definition for storage.
 * Only includes fields that can be safely serialized to JSON.
 * Non-serializable fields (fetch, authProvider, logger, etc.) must be
 * provided via code-defined MCP clients.
 */
export interface StorageMCPServerConfig {
  /** Transport type discriminator */
  type: 'stdio' | 'http';
  /** Command to execute (stdio transport) */
  command?: string;
  /** Arguments to pass to the command (stdio transport) */
  args?: string[];
  /** Environment variables for the subprocess (stdio transport) */
  env?: Record<string, string>;
  /** URL of the MCP server endpoint (http transport) — stored as string */
  url?: string;
  /** Timeout in milliseconds for server operations */
  timeout?: number;
  /**
   * Optional tool selection/filtering at the server level.
   * When provided, only tools listed here are exposed by this server.
   * When omitted, all tools from the server are exposed.
   */
  tools?: Record<string, StorageToolConfig>;
}

/**
 * MCP client version snapshot containing ALL configuration fields.
 * These fields live exclusively in version snapshot rows, not on the MCP client record.
 */
export interface StorageMCPClientSnapshotType {
  /** Display name of the MCP client configuration */
  name: string;
  /** Purpose description */
  description?: string;
  /** MCP servers keyed by server name */
  servers: Record<string, StorageMCPServerConfig>;
}

/**
 * Thin stored MCP client record type containing only metadata fields.
 * All configuration lives in version snapshots (StorageMCPClientSnapshotType).
 */
export interface StorageMCPClientType {
  /** Unique, immutable identifier */
  id: string;
  /** Client status: 'draft' on creation, 'published' when a version is activated */
  status: 'draft' | 'published' | 'archived';
  /** FK to mcp_client_versions.id - the currently active version */
  activeVersionId?: string;
  /** Author identifier for multi-tenant filtering */
  authorId?: string;
  /** Additional metadata for the MCP client */
  metadata?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Resolved stored MCP client type that combines the thin record with version snapshot config.
 * Returned by getMCPClientByIdResolved and listMCPClientsResolved.
 */
export type StorageResolvedMCPClientType = StorageMCPClientType &
  StorageMCPClientSnapshotType & {
    resolvedVersionId?: string;
  };

/**
 * Input for creating a new stored MCP client. Flat union of thin record fields
 * and initial configuration (used to create version 1).
 */
export type StorageCreateMCPClientInput = {
  /** Unique identifier for the MCP client */
  id: string;
  /** Author identifier for multi-tenant filtering */
  authorId?: string;
  /** Additional metadata for the MCP client */
  metadata?: Record<string, unknown>;
} & StorageMCPClientSnapshotType;

/**
 * Input for updating a stored MCP client. Includes metadata-level fields and optional config fields.
 * The handler layer separates these into record updates vs new-version creation.
 */
export type StorageUpdateMCPClientInput = {
  id: string;
  /** Author identifier for multi-tenant filtering */
  authorId?: string;
  /** Additional metadata for the MCP client */
  metadata?: Record<string, unknown>;
  /** FK to mcp_client_versions.id - the currently active version */
  activeVersionId?: string;
  /** Client status */
  status?: 'draft' | 'published' | 'archived';
} & Partial<StorageMCPClientSnapshotType>;

export type StorageListMCPClientsInput = {
  /**
   * Number of items per page, or `false` to fetch all records without pagination limit.
   * Defaults to 100 if not specified.
   */
  perPage?: number | false;
  /**
   * Zero-indexed page number for pagination.
   * Defaults to 0 if not specified.
   */
  page?: number;
  orderBy?: StorageOrderBy;
  /**
   * Filter MCP clients by author identifier.
   */
  authorId?: string;
  /**
   * Filter MCP clients by metadata key-value pairs.
   * All specified key-value pairs must match (AND logic).
   */
  metadata?: Record<string, unknown>;
  /**
   * Filter MCP clients by status.
   * Defaults to 'published' if not specified.
   */
  status?: 'draft' | 'published' | 'archived';
};

/** Paginated list output for thin stored MCP client records */
export type StorageListMCPClientsOutput = PaginationInfo & {
  mcpClients: StorageMCPClientType[];
};

/** Paginated list output for resolved stored MCP clients */
export type StorageListMCPClientsResolvedOutput = PaginationInfo & {
  mcpClients: StorageResolvedMCPClientType[];
};

// ============================================
// MCP Server Storage Types
// ============================================

/**
 * MCP server version snapshot containing ALL configuration fields.
 * These fields live exclusively in version snapshot rows, not on the MCP server record.
 *
 * Serializable metadata from MCPServerConfig. Non-serializable fields (tools, agents, workflows)
 * are stored as reference keys and resolved at hydration time.
 */
export interface StorageMCPServerSnapshotType {
  /** Display name of the MCP server */
  name: string;
  /** Semantic version string */
  version: string;
  /** Purpose description */
  description?: string;
  /** Instructions describing how to use the server */
  instructions?: string;
  /** Repository information for the server's source code */
  repository?: {
    url: string;
    type?: string;
    directory?: string;
  };
  /** Release date of this server version (ISO 8601 string) */
  releaseDate?: string;
  /** Whether this version is the latest available */
  isLatest?: boolean;
  /** Canonical packaging format (e.g., 'npm', 'docker', 'pypi', 'crates') */
  packageCanonical?: string;
  /**
   * Tool keys to include on this MCP server.
   * Keys are tool IDs registered in Mastra, values provide optional config overrides.
   */
  tools?: Record<string, StorageToolConfig>;
  /**
   * Agent keys to expose as tools on this MCP server.
   * Keys are agent IDs registered in Mastra, values provide optional config overrides.
   */
  agents?: Record<string, StorageToolConfig>;
  /**
   * Workflow keys to expose as tools on this MCP server.
   * Keys are workflow IDs registered in Mastra, values provide optional config overrides.
   */
  workflows?: Record<string, StorageToolConfig>;
}

/**
 * Thin stored MCP server record type containing only metadata fields.
 * All configuration lives in version snapshots (StorageMCPServerSnapshotType).
 */
export interface StorageMCPServerType {
  /** Unique, immutable identifier */
  id: string;
  /** Server status: 'draft' on creation, 'published' when a version is activated */
  status: 'draft' | 'published' | 'archived';
  /** FK to mcp_server_versions.id - the currently active version */
  activeVersionId?: string;
  /** Author identifier for multi-tenant filtering */
  authorId?: string;
  /** Additional metadata for the MCP server */
  metadata?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Resolved stored MCP server type that combines the thin record with version snapshot config.
 * Returned by getMCPServerByIdResolved and listMCPServersResolved.
 */
export type StorageResolvedMCPServerType = StorageMCPServerType &
  StorageMCPServerSnapshotType & {
    resolvedVersionId?: string;
  };

/**
 * Input for creating a new stored MCP server. Flat union of thin record fields
 * and initial configuration (used to create version 1).
 */
export type StorageCreateMCPServerInput = {
  /** Unique identifier for the MCP server */
  id: string;
  /** Author identifier for multi-tenant filtering */
  authorId?: string;
  /** Additional metadata for the MCP server */
  metadata?: Record<string, unknown>;
} & StorageMCPServerSnapshotType;

/**
 * Input for updating a stored MCP server. Includes metadata-level fields and optional config fields.
 * The handler layer separates these into record updates vs new-version creation.
 */
export type StorageUpdateMCPServerInput = {
  id: string;
  /** Author identifier for multi-tenant filtering */
  authorId?: string;
  /** Additional metadata for the MCP server */
  metadata?: Record<string, unknown>;
  /** FK to mcp_server_versions.id - the currently active version */
  activeVersionId?: string;
  /** Server status */
  status?: 'draft' | 'published' | 'archived';
} & Partial<StorageMCPServerSnapshotType>;

export type StorageListMCPServersInput = {
  /**
   * Number of items per page, or `false` to fetch all records without pagination limit.
   * Defaults to 100 if not specified.
   */
  perPage?: number | false;
  /**
   * Zero-indexed page number for pagination.
   * Defaults to 0 if not specified.
   */
  page?: number;
  orderBy?: StorageOrderBy;
  /**
   * Filter MCP servers by author identifier.
   */
  authorId?: string;
  /**
   * Filter MCP servers by metadata key-value pairs.
   * All specified key-value pairs must match (AND logic).
   */
  metadata?: Record<string, unknown>;
  /**
   * Filter MCP servers by status.
   * Defaults to 'published' if not specified.
   */
  status?: 'draft' | 'published' | 'archived';
};

/** Paginated list output for thin stored MCP server records */
export type StorageListMCPServersOutput = PaginationInfo & {
  mcpServers: StorageMCPServerType[];
};

/** Paginated list output for resolved stored MCP servers */
export type StorageListMCPServersResolvedOutput = PaginationInfo & {
  mcpServers: StorageResolvedMCPServerType[];
};

// ============================================
// Workspace Storage Types
// ============================================

/**
 * Serializable filesystem configuration for storage.
 * References a provider type string that the editor resolves at hydration time.
 */
export interface StorageFilesystemConfig {
  /** Provider type identifier (e.g., 's3', 'gcs', 'local') — resolved by the editor's filesystem registry */
  provider: string;
  /** Provider-specific configuration (bucket, basePath, etc.) */
  config: Record<string, unknown>;
  /** Whether the filesystem is read-only */
  readOnly?: boolean;
}

/**
 * Serializable sandbox configuration for storage.
 * References a provider type string that the editor resolves at hydration time.
 */
export interface StorageSandboxConfig {
  /** Provider type identifier (e.g., 'e2b') — resolved by the editor's sandbox registry */
  provider: string;
  /** Provider-specific configuration */
  config: Record<string, unknown>;
}

/**
 * Serializable search configuration for storage.
 * References vector store and embedder by provider/name rather than runtime instances.
 */
export interface StorageSearchConfig {
  /** Vector store provider identifier (e.g., 'pg', 'pinecone') */
  vectorProvider?: string;
  /** Vector store provider-specific configuration */
  vectorConfig?: Record<string, unknown>;
  /** Embedder provider identifier (e.g., 'openai', 'fastembed') */
  embedderProvider?: string;
  /** Embedder model name */
  embedderModel?: string;
  /** Embedder provider-specific configuration */
  embedderConfig?: Record<string, unknown>;
  /** BM25 keyword search config — true for defaults, or object for custom params */
  bm25?: boolean | { k1?: number; b?: number };
  /** Custom index name for the vector store */
  searchIndexName?: string;
  /** Paths to auto-index on init */
  autoIndexPaths?: string[];
}

/**
 * Serializable per-tool configuration for workspace tools.
 */
export interface StorageWorkspaceToolConfig {
  /** Whether the tool is enabled (default: true) */
  enabled?: boolean;
  /** Whether the tool requires user approval before execution (default: false) */
  requireApproval?: boolean;
  /** For write tools: require reading a file before writing to it */
  requireReadBeforeWrite?: boolean;
}

/**
 * Serializable workspace tools configuration for storage.
 */
export interface StorageWorkspaceToolsConfig {
  /** Default: whether all tools are enabled (default: true) */
  enabled?: boolean;
  /** Default: whether all tools require user approval (default: false) */
  requireApproval?: boolean;
  /** Per-tool overrides, keyed by workspace tool name */
  tools?: Record<string, StorageWorkspaceToolConfig>;
}

/**
 * Workspace version snapshot type containing ALL workspace configuration fields.
 * These fields live exclusively in version snapshot rows, not on the workspace record.
 */
export interface StorageWorkspaceSnapshotType {
  /** Display name of the workspace */
  name: string;
  /** Purpose description */
  description?: string;
  /** Primary filesystem configuration */
  filesystem?: StorageFilesystemConfig;
  /** Sandbox configuration */
  sandbox?: StorageSandboxConfig;
  /** Mounted filesystems keyed by mount path */
  mounts?: Record<string, StorageFilesystemConfig>;
  /** Search configuration (vector, embedder, BM25) */
  search?: StorageSearchConfig;
  /** Skill entity IDs assigned to this workspace */
  skills?: string[];
  /** Workspace tool configuration */
  tools?: StorageWorkspaceToolsConfig;
  /** Auto-sync between fs and sandbox (default: false) */
  autoSync?: boolean;
  /** Timeout for individual operations in milliseconds */
  operationTimeout?: number;
}

/**
 * Thin workspace record type containing only metadata fields.
 * All configuration lives in version snapshots (StorageWorkspaceSnapshotType).
 */
export interface StorageWorkspaceType {
  /** Unique, immutable identifier */
  id: string;
  /** Workspace status: 'draft' on creation, 'published' when a version is activated */
  status: 'draft' | 'published' | 'archived';
  /** FK to workspace_versions.id - the currently active version */
  activeVersionId?: string;
  /** Author identifier for multi-tenant filtering */
  authorId?: string;
  /** Additional metadata for the workspace */
  metadata?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Resolved workspace type that combines the thin record with version snapshot config.
 * Returned by getWorkspaceByIdResolved and listWorkspacesResolved.
 */
export type StorageResolvedWorkspaceType = StorageWorkspaceType &
  StorageWorkspaceSnapshotType & {
    resolvedVersionId?: string;
  };

/**
 * Input for creating a new workspace. Flat union of thin record fields
 * and initial configuration (used to create version 1).
 */
export type StorageCreateWorkspaceInput = {
  /** Unique identifier for the workspace */
  id: string;
  /** Author identifier for multi-tenant filtering */
  authorId?: string;
  /** Additional metadata for the workspace */
  metadata?: Record<string, unknown>;
} & StorageWorkspaceSnapshotType;

/**
 * Input for updating a workspace. Includes metadata-level fields and optional config fields.
 * The handler layer separates these into record updates vs new-version creation.
 */
export type StorageUpdateWorkspaceInput = {
  id: string;
  /** Author identifier for multi-tenant filtering */
  authorId?: string;
  /** Additional metadata for the workspace */
  metadata?: Record<string, unknown>;
  /** FK to workspace_versions.id - the currently active version */
  activeVersionId?: string;
  /** Workspace status */
  status?: 'draft' | 'published' | 'archived';
} & Partial<StorageWorkspaceSnapshotType>;

export type StorageListWorkspacesInput = {
  /**
   * Number of items per page, or `false` to fetch all records without pagination limit.
   * Defaults to 100 if not specified.
   */
  perPage?: number | false;
  /**
   * Zero-indexed page number for pagination.
   * Defaults to 0 if not specified.
   */
  page?: number;
  orderBy?: StorageOrderBy;
  /**
   * Filter workspaces by author identifier.
   */
  authorId?: string;
  /**
   * Filter workspaces by metadata key-value pairs.
   * All specified key-value pairs must match (AND logic).
   */
  metadata?: Record<string, unknown>;
};

/** Paginated list output for thin workspace records */
export type StorageListWorkspacesOutput = PaginationInfo & {
  workspaces: StorageWorkspaceType[];
};

/** Paginated list output for resolved workspaces */
export type StorageListWorkspacesResolvedOutput = PaginationInfo & {
  workspaces: StorageResolvedWorkspaceType[];
};

// ============================================
// Skill Storage Types
// ============================================

/**
 * Serializable content source for skill storage.
 * Mirrors the runtime ContentSource but stored as plain JSON.
 */
export type StorageContentSource =
  | { type: 'external'; packagePath: string }
  | { type: 'local'; projectPath: string }
  | { type: 'managed'; mastraPath: string };

/**
 * A node in the skill file tree (folder or file with inline content).
 * Used for round-tripping the full file structure through the UI.
 */
export interface StorageSkillFileNode {
  id?: string;
  name: string;
  type: 'file' | 'folder';
  content?: string;
  children?: StorageSkillFileNode[];
}

/**
 * Skill version snapshot type containing ALL skill definition fields.
 * These fields live exclusively in version snapshot rows, not on the skill record.
 */
export interface StorageSkillSnapshotType {
  /** Skill name (1-64 chars, lowercase, hyphens only) */
  name: string;
  /** Description of what the skill does and when to use it */
  description: string;
  /** Markdown instructions from SKILL.md body */
  instructions: string;
  /** Optional license identifier */
  license?: string;
  /** Optional compatibility requirements */
  compatibility?: unknown;
  /** Source of the skill */
  source?: StorageContentSource;
  /** List of reference file paths */
  references?: string[];
  /** List of script file paths */
  scripts?: string[];
  /** List of asset file paths */
  assets?: string[];
  /** Optional arbitrary metadata */
  metadata?: Record<string, unknown>;
  /** Full file tree structure (folders, files with content) for round-tripping in the UI */
  files?: StorageSkillFileNode[];
  /** Content-addressable file tree manifest for this skill version */
  tree?: SkillVersionTree;
}

/**
 * Thin skill record type containing only metadata fields.
 * All definition content lives in version snapshots (StorageSkillSnapshotType).
 */
export interface StorageSkillType {
  /** Unique, immutable identifier */
  id: string;
  /** Skill status: 'draft' on creation, 'published' when a version is activated */
  status: 'draft' | 'published' | 'archived';
  /** FK to skill_versions.id - the currently active version */
  activeVersionId?: string;
  /** Author identifier for multi-tenant filtering */
  authorId?: string;
  /**
   * Access control: 'private' = only owner/admins, 'public' = anyone.
   * May be undefined for legacy records created before visibility was introduced.
   */
  visibility?: StorageVisibility;
  /**
   * Denormalized count of favorites on this skill. Maintained by the favorites
   * storage domain. Optional; treat undefined as 0 for legacy rows.
   */
  favoriteCount?: number;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Resolved skill type that combines the thin record with version snapshot content.
 * Returned by getSkillByIdResolved and listSkillsResolved.
 */
export type StorageResolvedSkillType = StorageSkillType &
  StorageSkillSnapshotType & {
    resolvedVersionId?: string;
  };

/**
 * Input for creating a new skill. Flat union of thin record fields
 * and initial content (used to create version 1).
 */
export type StorageCreateSkillInput = {
  /** Unique identifier for the skill */
  id: string;
  /** Author identifier for multi-tenant filtering */
  authorId?: string;
  /** Access control visibility */
  visibility?: StorageVisibility;
} & StorageSkillSnapshotType;

/**
 * Input for updating a skill. Includes metadata-level fields and optional content fields.
 * The handler layer separates these into record updates vs new-version creation.
 */
export type StorageUpdateSkillInput = {
  id: string;
  /** Author identifier for multi-tenant filtering */
  authorId?: string;
  /** Access control visibility */
  visibility?: StorageVisibility;
  /** FK to skill_versions.id - the currently active version */
  activeVersionId?: string;
  /** Skill status */
  status?: 'draft' | 'published' | 'archived';
} & Partial<StorageSkillSnapshotType>;

export type StorageListSkillsInput = {
  /**
   * Number of items per page, or `false` to fetch all records without pagination limit.
   * Defaults to 100 if not specified.
   */
  perPage?: number | false;
  /**
   * Zero-indexed page number for pagination.
   * Defaults to 0 if not specified.
   */
  page?: number;
  orderBy?: StorageOrderBy;
  /**
   * Filter skills by author identifier.
   */
  authorId?: string;
  /**
   * Filter skills by visibility (exact match).
   */
  visibility?: StorageVisibility;
  /**
   * Filter skills by status (exact match).
   */
  status?: StorageSkillType['status'];
  /**
   * Filter skills by metadata key-value pairs.
   * All specified key-value pairs must match (AND logic).
   */
  metadata?: Record<string, unknown>;
  /**
   * Restrict results to this set of skill IDs. Used by the favorites feature
   * to fetch a specific subset of favorited skills. When provided as an
   * empty array, the result is empty.
   */
  entityIds?: string[];
  /**
   * When set, skills favorited by this user are returned first, ordered
   * by `(is_favorited DESC, <existing orderBy>, id ASC)` over the full
   * candidate set before pagination. Implementations that don't support
   * favorited-first sort treat this as undefined.
   */
  pinFavoritedFor?: string;
  /**
   * When true, only skills favorited by `pinFavoritedFor` are returned.
   * Requires `pinFavoritedFor` to be set. SQL backends collapse this into
   * the same JOIN used for favorited-first sort.
   */
  favoritedOnly?: boolean;
};

/** Paginated list output for thin skill records */
export type StorageListSkillsOutput = PaginationInfo & {
  skills: StorageSkillType[];
};

/** Paginated list output for resolved skills */
export type StorageListSkillsResolvedOutput = PaginationInfo & {
  skills: StorageResolvedSkillType[];
};

/**
 * Per-skill configuration stored in agent snapshots.
 * Allows overriding skill description and instructions for a specific agent context.
 */
export interface StorageSkillConfig {
  /** Custom description override for this skill in this agent context */
  description?: string;
  /** Custom instructions override for this skill in this agent context */
  instructions?: string;
  /** Pin to a specific version ID. Takes precedence over strategy. */
  pin?: string;
  /** Resolution strategy: 'latest' = latest published version, 'live' = read from filesystem */
  strategy?: 'latest' | 'live';
}

/**
 * A single entry in a skill version's file tree manifest.
 * Maps a file path to its content-addressable blob hash.
 */
export interface SkillVersionTreeEntry {
  /** SHA-256 hash of the file content (content-addressable key) */
  blobHash: string;
  /** File size in bytes */
  size: number;
  /** Optional MIME type */
  mimeType?: string;
  /**
   * Content encoding used in the blob store.
   * - 'utf-8' (default): content stored as UTF-8 text
   * - 'base64': content stored as base64-encoded string (for binary files like images)
   */
  encoding?: 'utf-8' | 'base64';
}

/**
 * Complete file tree manifest for a skill version.
 * Maps relative file paths to their blob entries.
 * This is stored as JSONB on the skill version row.
 *
 * Example:
 * {
 *   "SKILL.md": { blobHash: "abc123...", size: 1024, mimeType: "text/markdown" },
 *   "references/api.md": { blobHash: "def456...", size: 512, mimeType: "text/markdown" },
 *   "scripts/setup.sh": { blobHash: "ghi789...", size: 256, mimeType: "text/x-shellscript" }
 * }
 */
export interface SkillVersionTree {
  entries: Record<string, SkillVersionTreeEntry>;
}

/**
 * A stored blob entry in the content-addressable blob store.
 */
export interface StorageBlobEntry {
  /** SHA-256 hash of the content (primary key) */
  hash: string;
  /** The file content (text) */
  content: string;
  /** File size in bytes */
  size: number;
  /** Optional MIME type */
  mimeType?: string;
  /** When the blob was first stored */
  createdAt: Date;
}

/**
 * Workspace reference configuration stored in agent snapshots.
 * Can reference a stored workspace by ID, provide inline workspace config,
 * or name a registered workspace provider to build the entire workspace.
 */
export type StorageWorkspaceRef =
  | { type: 'id'; workspaceId: string }
  | { type: 'inline'; config: StorageWorkspaceSnapshotType }
  | { type: 'provider'; provider: string; config: Record<string, unknown> };

/**
 * Memory reference configuration stored in agent snapshots.
 * - `{ type: 'id', memoryId }` references a Memory instance registered on Mastra
 *   (looked up by registry key first, then by the instance's own id).
 * - `{ type: 'inline', config }` builds a new Memory from serialized config.
 * - An untagged `SerializedMemoryConfig` is the legacy inline form and behaves like `inline`.
 */
export type StorageMemoryRef =
  | { type: 'id'; memoryId: string }
  | { type: 'inline'; config: SerializedMemoryConfig }
  | SerializedMemoryConfig;

// ============================================
// Workflow Storage Types
// ============================================

export interface UpdateWorkflowStateOptions {
  status: WorkflowRunStatus;
  /** The workflow's output. Only set when the run succeeded. */
  result?: any;
  /** See `WorkflowRunState.resultFormat`. */
  resultFormat?: 'output';
  error?: SerializedError;
  suspendedPaths?: Record<string, number[]>;
  waitingPaths?: Record<string, number[]>;
  resumeLabels?: Record<string, { stepId: string; foreachIndex?: number }>;
  activePaths?: Array<number>;
  activeStepsPath?: Record<string, number[]>;
  /**
   * Tracing context for span continuity during suspend/resume.
   * Persisted when workflow suspends to enable linking resumed spans
   * as children of the original suspended span.
   */
  tracingContext?: {
    traceId?: string;
    spanId?: string;
    parentSpanId?: string;
  };
  /** When an agent resume claimed this suspended run. See `WorkflowRunState.resumeClaimedAt`. */
  resumeClaimedAt?: number;
  /** The claim an agent resume started under a run-ownership lease. See `WorkflowRunState.resumeLeasedClaimAt`. */
  resumeLeasedClaimAt?: number;
  /** What an agent resume claims this run with. See `WorkflowRunState.resumeClaimIntent`. */
  resumeClaimIntent?: WorkflowRunState['resumeClaimIntent'];
  /** The `workflow.start` event that took this run from `pending`. See `WorkflowRunState.startEventId`. */
  startEventId?: string;
  /**
   * Optional compare-and-set guard. When provided, the update is applied only if the
   * persisted snapshot's status matches one of these values. Otherwise the update is a
   * no-op and `updateWorkflowState` resolves to `undefined`.
   *
   * This is only enforced atomically by stores that report `supportsConcurrentUpdates()`,
   * because those stores load and write the snapshot inside a single critical section.
   * Stores without concurrent update support apply it on a best-effort basis.
   *
   * This field is a guard only: it is never merged into the persisted snapshot.
   */
  expectedStatus?: WorkflowRunStatus | WorkflowRunStatus[];
}

/**
 * Returns true when a snapshot's current status satisfies an `expectedStatus` guard.
 * Stores call this inside their `updateWorkflowState` critical section.
 */
export function matchesExpectedWorkflowStatus(
  currentStatus: WorkflowRunStatus | undefined,
  expectedStatus: UpdateWorkflowStateOptions['expectedStatus'],
): boolean {
  if (expectedStatus === undefined) return true;
  const expected = Array.isArray(expectedStatus) ? expectedStatus : [expectedStatus];
  return currentStatus !== undefined && expected.includes(currentStatus);
}

function unwrapSchema(schema: z.ZodTypeAny): { base: z.ZodTypeAny; nullable: boolean } {
  let current = schema;
  let nullable = false;

  while (true) {
    const typeName = getZodTypeName(current);
    if (!typeName) break;

    if (typeName === 'ZodNullable' || typeName === 'ZodOptional') {
      nullable = true;
    }

    const inner = getZodInnerType(current, typeName);
    if (!inner) break;
    current = inner;
  }

  return { base: current, nullable };
}

/**
 * Extract checks array from Zod schema, compatible with both Zod 3 and Zod 4.
 * Zod 3 uses _def.checks with {kind: "..."} objects
 * Zod 4 uses _zod.def.checks with {def: {check: "...", format: "..."}} objects
 */
function getZodChecks(schema: z.ZodTypeAny): Array<{ kind: string }> {
  // Zod 4 structure: checks have def.check instead of kind
  if ('_zod' in schema) {
    const zodV4 = schema as { _zod?: { def?: { checks?: unknown[] } } };
    const checks = zodV4._zod?.def?.checks;

    if (checks && Array.isArray(checks)) {
      return checks.map((check: unknown) => {
        // Type guard for Zod v4 check structure
        if (
          typeof check === 'object' &&
          check !== null &&
          'def' in check &&
          typeof check.def === 'object' &&
          check.def !== null
        ) {
          const def = check.def as Record<string, unknown>;

          // For number checks in Zod 4, format:"safeint" means int()
          if (def.check === 'number_format' && def.format === 'safeint') {
            return { kind: 'int' };
          }

          // For string checks in Zod 4, check type is the format name
          if (def.check === 'string_format' && typeof def.format === 'string') {
            return { kind: def.format }; // e.g., "uuid", "email", etc.
          }

          // Generic mapping: use the check type as kind
          return { kind: typeof def.check === 'string' ? def.check : 'unknown' };
        }

        return { kind: 'unknown' };
      });
    }
  }

  // Zod 3 structure: checks already have kind property
  if ('_def' in schema) {
    const zodV3 = schema as { _def?: { checks?: Array<{ kind: string }> } };
    const checks = zodV3._def?.checks;

    if (checks && Array.isArray(checks)) {
      return checks;
    }
  }

  return [];
}

function zodToStorageType(schema: z.ZodTypeAny): StorageColumnType {
  const typeName = getZodTypeName(schema);

  if (typeName === 'ZodString') {
    // Check for UUID validation
    const checks = getZodChecks(schema);
    if (checks.some(c => c.kind === 'uuid')) {
      return 'uuid';
    }
    return 'text';
  }
  if (typeName === 'ZodNativeEnum' || typeName === 'ZodEnum') {
    return 'text';
  }
  if (typeName === 'ZodNumber') {
    // Check for integer validation
    const checks = getZodChecks(schema);
    return checks.some(c => c.kind === 'int') ? 'integer' : 'float';
  }
  // Both ZodBigInt (v3) and ZodBigint (v4) should map to bigint
  if (typeName === 'ZodBigInt' || typeName === 'ZodBigint') {
    return 'bigint';
  }
  if (typeName === 'ZodDate') {
    return 'timestamp';
  }
  if (typeName === 'ZodBoolean') {
    return 'boolean';
  }
  // fall back for objects/records/unknown
  return 'jsonb';
}

/**
 * Converts a zod schema into a database schema
 * @param zObject A zod schema object
 * @returns database schema record with StorageColumns
 */
export function buildStorageSchema<Shape extends z.ZodRawShape>(
  zObject: z.ZodObject<Shape>,
): Record<keyof Shape & string, StorageColumn> {
  const shape = zObject.shape;
  const result: Record<string, StorageColumn> = {};

  for (const [key, field] of Object.entries(shape)) {
    const { base, nullable } = unwrapSchema(field as z.ZodTypeAny);
    result[key] = {
      type: zodToStorageType(base),
      nullable,
    };
  }

  return result as Record<keyof Shape & string, StorageColumn>;
}

// ============================================
// Browser Configuration Types
// ============================================

/**
 * Browser configuration stored in agent snapshots.
 *
 * Only stable, declarative configuration is persisted here. Runtime/security
 * concerns (cdpUrl, scope, profile, executablePath) belong in the BrowserProvider
 * registration where they're set per-instance via `createBrowser`.
 *
 * Runtime-only options (onLaunch, onClose, cdpUrl as function) are never stored.
 */
export interface StorageBrowserConfig {
  /** Provider type identifier (e.g., 'stagehand', 'playwright') — resolved by the editor's browser registry */
  provider: string;

  /**
   * Whether to run the browser in headless mode (no visible UI).
   * @default true
   */
  headless?: boolean;

  /**
   * Browser viewport dimensions.
   * Controls the size of the browser window and how websites render.
   */
  viewport?: {
    width: number;
    height: number;
  };

  /**
   * Default timeout in milliseconds for browser operations.
   * @default 10000 (10 seconds)
   */
  timeout?: number;

  /**
   * Screencast options for streaming browser frames.
   */
  screencast?: {
    /** Image format (default: 'jpeg') */
    format?: 'jpeg' | 'png';
    /** JPEG quality 0-100 (default: 80) */
    quality?: number;
    /** Max width in pixels (default: 1280) */
    maxWidth?: number;
    /** Max height in pixels (default: 720) */
    maxHeight?: number;
    /** Capture every Nth frame (default: 1) */
    everyNthFrame?: number;
  };
}

/**
 * Browser reference configuration stored in agent snapshots.
 * Provides inline browser config that the editor resolves at hydration time.
 */
export type StorageBrowserRef = { type: 'inline'; config: StorageBrowserConfig };

// ============================================
// Dataset Types
// ============================================

export type TargetType = 'agent' | 'agent-controller' | 'workflow' | 'scorer' | 'processor';

export interface DatasetRecord {
  id: string;
  name: string;
  description?: string;
  metadata?: Record<string, unknown>;
  inputSchema?: Record<string, unknown>;
  groundTruthSchema?: Record<string, unknown>;
  requestContextSchema?: Record<string, unknown>;
  tags?: string[] | null;
  targetType?: TargetType | null;
  targetIds?: string[] | null;
  scorerIds?: string[] | null;
  /** Multi-tenant organization/account scope. */
  organizationId?: string | null;
  /** Platform project scope. Pairs with {@link DatasetRecord.organizationId} to form the dataset's tenancy bucket. */
  projectId?: string | null;
  /** Recurring-problem fingerprint (e.g. detector-emitted candidate key). */
  candidateKey?: string | null;
  /** Incident-specific identifier minted by the detector. */
  candidateId?: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface DatasetItemSource {
  type: 'csv' | 'json' | 'trace' | 'llm' | 'experiment-result' | 'candidate-screener';
  referenceId?: string;
}

/**
 * A single static tool mock authored on a dataset item (output-only in v1).
 * Structurally mirrors `ItemToolMock` in the experiment engine; kept local here
 * to avoid a storage→datasets import cycle.
 */
export interface DatasetItemToolMock {
  toolName: string;
  args: Record<string, unknown>;
  output: unknown;
  /** Argument matching mode. `strict` (default) deep-equals args; `ignore` matches on toolName only. */
  matchArgs?: 'strict' | 'ignore';
}

/**
 * Diagnostic receipt for tool-mock usage on a single experiment result.
 * Structurally mirrors `ToolMockReport` in the experiment engine.
 */
export type DatasetUnmockedToolPolicy = 'allow' | 'deny';

export interface DatasetToolMockReport {
  served: { mockIndex: number; toolName: string; args: unknown }[];
  unconsumed: { mockIndex: number; toolName: string; args: unknown }[];
  liveCalls: { toolName: string; args: unknown }[];
  failure?: {
    code: 'TOOL_MOCK_MISMATCH' | 'TOOL_MOCK_EXHAUSTED' | 'TOOL_MOCK_NOT_DECLARED';
    toolName: string;
    args: unknown;
  };
}

export interface DatasetItem {
  id: string;
  datasetId: string;
  datasetVersion: number;
  /** Caller-defined, dataset-local logical identity. Immutable after insertion. */
  externalId?: string | null;
  /** Inherited from the parent dataset at insert time. */
  organizationId?: string | null;
  /** Inherited from the parent dataset at insert time. */
  projectId?: string | null;
  input: unknown;
  groundTruth?: unknown;
  expectedTrajectory?: unknown;
  toolMocks?: DatasetItemToolMock[] | null;
  unmockedToolPolicy?: DatasetUnmockedToolPolicy | null;
  scorerIds?: string[] | null;
  requestContext?: Record<string, unknown> | null;
  metadata?: Record<string, unknown> | null;
  source?: DatasetItemSource | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface DatasetItemRow {
  id: string;
  datasetId: string;
  datasetVersion: number;
  /** Caller-defined, dataset-local logical identity. Immutable across SCD-2 history. */
  externalId?: string | null;
  /** Inherited from the parent dataset at insert time. */
  organizationId?: string | null;
  /** Inherited from the parent dataset at insert time. */
  projectId?: string | null;
  validTo: number | null;
  isDeleted: boolean;
  input: unknown;
  groundTruth?: unknown;
  expectedTrajectory?: unknown;
  toolMocks?: DatasetItemToolMock[] | null;
  unmockedToolPolicy?: DatasetUnmockedToolPolicy | null;
  scorerIds?: string[] | null;
  requestContext?: Record<string, unknown> | null;
  metadata?: Record<string, unknown> | null;
  source?: DatasetItemSource | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface DatasetVersion {
  id: string;
  datasetId: string;
  version: number;
  createdAt: Date;
}

// Dataset CRUD Input/Output Types

export interface CreateDatasetInput {
  /**
   * Optional caller-defined durable identity. When provided, storage adapters atomically create
   * the dataset or return the compatible dataset that already owns this ID.
   */
  id?: string;
  name: string;
  description?: string;
  metadata?: Record<string, unknown>;
  inputSchema?: Record<string, unknown> | null;
  groundTruthSchema?: Record<string, unknown> | null;
  requestContextSchema?: Record<string, unknown> | null;
  /**
   * Discriminator for the target this dataset's items will be replayed against.
   * Optional because a dataset can exist purely as a collection of items
   * (e.g. emitted by a detector for a target kind OSS doesn't yet know how to
   * run). Datasets created without a {@link TargetType} are **not
   * experiment-eligible**: the experiment runner requires a non-null
   * {@link CreateExperimentInput.targetType} to resolve an executor, so a
   * downstream consumer must either set this on create or refuse to run an
   * experiment against the dataset.
   */
  targetType?: TargetType;
  targetIds?: string[];
  scorerIds?: string[];
  /**
   * Multi-tenant organization/account scope. Stamped onto every item inserted into this dataset.
   * Immutable after create — items inherit this from the parent dataset on every write, so changing
   * it later would corrupt SCD-2 tombstone history. Intentionally absent from {@link UpdateDatasetInput}.
   */
  organizationId?: string | null;
  /**
   * Platform project scope. Stamped onto every item inserted into this dataset.
   * Pairs with {@link CreateDatasetInput.organizationId} to form the (organizationId, projectId)
   * tenancy bucket. Immutable after create — see {@link CreateDatasetInput.organizationId}.
   */
  projectId?: string | null;
  /**
   * Recurring-problem fingerprint (e.g. detector-emitted candidate key).
   * Immutable after create — pairs with {@link CreateDatasetInput.candidateId} to identify
   * the dataset's source incident and must not drift over the dataset's lifetime.
   */
  candidateKey?: string | null;
  /**
   * Incident-specific identifier minted by the detector.
   * Immutable after create — see {@link CreateDatasetInput.candidateKey}.
   */
  candidateId?: string | null;
}

/**
 * Update input for a dataset. Tenancy ({@link CreateDatasetInput.organizationId},
 * {@link CreateDatasetInput.projectId}) and candidate identity
 * ({@link CreateDatasetInput.candidateKey}, {@link CreateDatasetInput.candidateId})
 * are intentionally omitted from the payload: they are set once at create time and must
 * remain immutable so item SCD-2 history (which inherits these fields per-write from the
 * parent dataset) stays consistent across the dataset's lifetime.
 *
 * The optional `filters` field is a *read scope*, not a payload update — when provided,
 * the update is only applied if the target dataset row also matches the tenancy filters.
 * Callers that know the tenant should pass this to prevent cross-tenant updates via a
 * leaked dataset ID.
 */
export interface UpdateDatasetInput {
  id: string;
  name?: string;
  description?: string;
  metadata?: Record<string, unknown>;
  inputSchema?: Record<string, unknown> | null;
  groundTruthSchema?: Record<string, unknown> | null;
  requestContextSchema?: Record<string, unknown> | null;
  tags?: string[] | null;
  targetType?: TargetType | null;
  targetIds?: string[] | null;
  scorerIds?: string[] | null;
  /** Tenancy read-scope. When set, the update only applies if the row matches; otherwise it is treated as NOT_FOUND. */
  filters?: DatasetTenancyFilters;
}

/**
 * The mutable, user-supplied payload portion of a dataset item.
 *
 * Identity (`id`, `datasetId`) and storage-managed audit fields (`datasetVersion`,
 * `organizationId`, `projectId`, `createdAt`, `updatedAt`) live on {@link DatasetItem}
 * and are not part of the payload.
 *
 * Used as the base shape for {@link AddDatasetItemInput} and
 * {@link BatchInsertItemsInput.items}, and (as `Partial<…>`) for
 * {@link UpdateDatasetItemInput}.
 */
export interface DatasetItemPayload {
  /**
   * Optional caller-defined identity scoped to this dataset. Reusing an identity
   * with the originally accepted payload is idempotent; incompatible reuse fails.
   */
  externalId?: string;
  input: unknown;
  groundTruth?: unknown;
  expectedTrajectory?: unknown;
  toolMocks?: DatasetItemToolMock[];
  /** Overrides the experiment's handling of tool calls not declared in `toolMocks`. */
  unmockedToolPolicy?: DatasetUnmockedToolPolicy;
  scorerIds?: string[];
  requestContext?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  source?: DatasetItemSource;
}

export interface AddDatasetItemInput extends DatasetItemPayload {
  datasetId: string;
  /**
   * Tenancy read-scope for the parent dataset. When set, the insert is rejected
   * (NOT_FOUND) if the parent dataset row does not match the tenancy filters —
   * prevents adding items to a dataset in another tenant via a leaked datasetId.
   */
  filters?: DatasetTenancyFilters;
}

/**
 * Update input for a dataset item. All payload fields are optional; only the
 * provided fields are patched.
 *
 * The optional `filters` field is a tenancy read-scope for the parent dataset;
 * see {@link AddDatasetItemInput.filters}.
 */
export interface UpdateDatasetItemInput extends Partial<Omit<DatasetItemPayload, 'externalId' | 'scorerIds'>> {
  id: string;
  datasetId: string;
  /** Only save if this item's current datasetVersion matches the version the caller read. */
  expectedItemVersion?: number;
  scorerIds?: string[] | null;
  filters?: DatasetTenancyFilters;
}

export interface DatasetItemIdentityConflictDetail {
  index: number;
  externalId: string;
  existingItemId: string;
  reason: 'payload_mismatch' | 'deleted';
}

/**
 * Delete input for a single dataset item. The optional `filters` field is a
 * tenancy read-scope for the parent dataset; see {@link AddDatasetItemInput.filters}.
 */
export interface DeleteDatasetItemInput {
  id: string;
  datasetId: string;
  filters?: DatasetTenancyFilters;
}

/**
 * Permanently scrubs user-supplied content from every SCD-2 row for an item
 * and from experiment results that reference it, while retaining identity and
 * versioning skeletons for referential integrity and reproducibility.
 */
export interface PurgeDatasetItemInput {
  id: string;
  datasetId: string;
  filters?: DatasetTenancyFilters;
}

export interface DatasetTenancyFilters {
  organizationId?: string;
  projectId?: string;
}

export interface ListDatasetsFilters extends DatasetTenancyFilters {
  candidateKey?: string;
  candidateId?: string;
  /**
   * Filter by dataset target type (agent | workflow | scorer | processor).
   */
  targetType?: TargetType;
  /**
   * Filter to datasets whose `targetIds` intersect this list. A dataset
   * matches if any of its targetIds is in this array. An empty array is
   * treated as "no filter" (matches all datasets), not "match none".
   */
  targetIds?: string[];
  /**
   * Only return datasets with these IDs. Unlike `targetIds`, an empty array
   * matches no datasets.
   */
  datasetIds?: string[];
  /**
   * Substring match on dataset `name`, case-insensitive.
   */
  name?: string;
}

export type DatasetOrderByField = 'createdAt' | 'updatedAt' | 'name';
export type DatasetItemOrderByField = 'createdAt' | 'updatedAt';
export type ExperimentOrderByField = 'createdAt' | 'status';
export type ExperimentResultOrderByField = 'startedAt' | 'createdAt';

export interface ListOrderBy<TField extends string> {
  field?: TField;
  direction?: ThreadSortDirection;
}

export interface ListDatasetsInput {
  pagination: StoragePagination;
  filters?: ListDatasetsFilters;
  /** Sort order. Defaults to `createdAt DESC`. Ties are broken by `id ASC`. */
  orderBy?: ListOrderBy<DatasetOrderByField>;
}

export interface ListDatasetsOutput {
  datasets: DatasetRecord[];
  pagination: PaginationInfo;
}

export interface ListDatasetItemsInput {
  datasetId: string;
  version?: number;
  search?: string;
  pagination: StoragePagination;
  filters?: DatasetTenancyFilters;
  /** Sort order. Defaults to `createdAt DESC`. Ties are broken by `id ASC`. */
  orderBy?: ListOrderBy<DatasetItemOrderByField>;
}

export interface ListDatasetItemsOutput {
  items: DatasetItem[];
  pagination: PaginationInfo;
}

export interface ListDatasetVersionsInput {
  datasetId: string;
  pagination: StoragePagination;
}

export interface ListDatasetVersionsOutput {
  versions: DatasetVersion[];
  pagination: PaginationInfo;
}

export interface BatchInsertItemsInput {
  datasetId: string;
  items: DatasetItemPayload[];
  /** Tenancy read-scope for the parent dataset; see {@link AddDatasetItemInput.filters}. */
  filters?: DatasetTenancyFilters;
}

export interface BatchDeleteItemsInput {
  datasetId: string;
  itemIds: string[];
  /** Tenancy read-scope for the parent dataset; see {@link AddDatasetItemInput.filters}. */
  filters?: DatasetTenancyFilters;
}

// ============================================
// Experiment Types (Dataset Experiments)
// ============================================

export type ExperimentStatus = 'pending' | 'running' | 'completed' | 'failed';

/**
 * Caller-provided information describing the source of an experiment execution.
 *
 * A typical mapping is source system, source-owned identifier, and revision. For
 * example, `source: 'github'`, `sourceId: 'mastra-ai/mastra'`, and
 * `sourceVersion: '<commit-sha>'`. These values are persisted as unverified
 * caller claims; use {@link ExperimentRunnerAttestation} for trusted
 * runner-generated execution identity.
 *
 * Provenance is assigned when an experiment is created and cannot be changed
 * through the experiment update contract.
 */
export interface ExperimentProvenance {
  /** Source system or source kind, such as `github`, `ci`, or `local`. */
  source?: string;
  /** Stable identifier owned by the source, such as a repository or benchmark definition. */
  sourceId?: string;
  /** Revision of the source, such as a commit SHA, release version, or configuration digest. */
  sourceVersion?: string;
  /** Additional caller-defined source context. */
  metadata?: Record<string, unknown>;
}

/**
 * Caller-defined dimensions used to group related experiment executions.
 *
 * For a study comparing baseline and candidate variants across repeated trials:
 * - `experimentSetId` identifies the overall study and is shared by every related run.
 * - `comparisonId` identifies one controlled comparison within the study and is
 *   shared by all variants and trials in that comparison.
 * - `variantId` identifies an alternative within the comparison, such as
 *   `baseline` or `candidate`.
 * - `trialIndex` is the zero-based repetition index for that variant.
 *
 * The natural caller-defined identity is
 * `(experimentSetId, comparisonId, variantId, trialIndex)`. Mastra does not
 * enforce uniqueness or require every dimension, so callers own identifier scope
 * and consistency. Grouping is assigned when an experiment is created and cannot
 * be changed through the experiment update contract.
 *
 * @example
 * ```ts
 * const sharedGrouping = {
 *   experimentSetId: 'support-agent-benchmark',
 *   comparisonId: 'prompt-v1-vs-v2',
 * };
 *
 * const runs = [
 *   { ...sharedGrouping, variantId: 'baseline', trialIndex: 0 },
 *   { ...sharedGrouping, variantId: 'baseline', trialIndex: 1 },
 *   { ...sharedGrouping, variantId: 'candidate', trialIndex: 0 },
 *   { ...sharedGrouping, variantId: 'candidate', trialIndex: 1 },
 * ];
 * ```
 */
export interface ExperimentGrouping {
  /** Overall study or benchmark campaign identifier. */
  experimentSetId?: string;
  /** Controlled comparison identifier within the experiment set. */
  comparisonId?: string;
  /** Alternative identifier within the comparison. */
  variantId?: string;
  /** Zero-based repetition index for the variant. */
  trialIndex?: number;
}

/** Trusted runner-generated execution identity. Not accepted by caller-facing run APIs. */
export interface ExperimentRunnerAttestation {
  runnerId: string;
  invocationId: string;
  runnerVersion?: string;
}

export interface Experiment {
  id: string;
  name?: string;
  description?: string;
  metadata?: Record<string, unknown>;
  provenance?: ExperimentProvenance | null;
  runnerAttestation?: ExperimentRunnerAttestation | null;
  experimentSetId?: string | null;
  comparisonId?: string | null;
  variantId?: string | null;
  trialIndex?: number | null;
  datasetId: string | null;
  datasetVersion: number | null;
  /**
   * The kind of executor this experiment runs against (agent / workflow / scorer / processor).
   *
   * `null` for caller-driven ingestion experiments: the caller executes items
   * itself and submits results, so there is no registered target to resolve.
   * Runner-owned and item-run experiments always carry a non-null target.
   */
  targetType: TargetType | null;
  targetId: string | null;
  /**
   * Run-level scorer IDs pinned at create time for caller-driven experiments.
   * Acts as the highest-priority scorer source when Mastra executes items
   * (`runExperimentItem`), mirroring the runner's `scorers` option. `null`
   * falls through to item-level then dataset-level scorer IDs.
   */
  scorerIds?: string[] | null;
  /**
   * Stored-scorer versions pinned at create time, keyed by scorer ID. Every item
   * is scored by these versions even if the stored scorer is edited during the
   * run. Code scorers have no entry. `null` resolves each scorer's current version.
   */
  scorerVersions?: Record<string, string> | null;
  status: ExperimentStatus;
  totalItems: number;
  succeededCount: number;
  failedCount: number;
  skippedCount: number;
  agentVersion?: string | null;
  /** Multi-tenant organization/account scope. Hydrated from the parent dataset on create. */
  organizationId?: string | null;
  /** Platform project scope. Pairs with {@link Experiment.organizationId} to form the experiment's tenancy bucket. */
  projectId?: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type ExperimentResultStatus = 'needs-review' | 'reviewed' | 'complete';

export interface ExperimentResult {
  id: string;
  experimentId: string;
  itemId: string;
  itemDatasetVersion: number | null;
  input: unknown;
  output: unknown | null;
  groundTruth: unknown | null;
  metadata: Record<string, unknown> | null;
  error: { message: string; stack?: string; code?: string } | null;
  startedAt: Date;
  completedAt: Date;
  retryCount: number;
  /**
   * Zero-based repetition index for this item within the experiment. Part of
   * the natural result identity `(experimentId, itemId, attempt)` used by
   * {@link ExperimentsStorage.upsertExperimentResult} so external runners can
   * retry submissions safely (retries converge on one row) while repeated
   * trials use distinct attempt values on purpose.
   */
  attempt: number;
  traceId: string | null;
  status: ExperimentResultStatus | null;
  tags: string[] | null;
  comment?: string | null;
  toolMockReport?: DatasetToolMockReport | null;
  /** Multi-tenant organization/account scope. Denormalized from the parent experiment for efficient tenancy-scoped queries. */
  organizationId?: string | null;
  /** Platform project scope. Pairs with {@link ExperimentResult.organizationId} to form the result's tenancy bucket. */
  projectId?: string | null;
  createdAt: Date;
}

export interface UpdateExperimentResultInput {
  id: string;
  /** When provided, the update will only succeed if the result belongs to this experiment */
  experimentId?: string;
  status?: ExperimentResultStatus | null;
  tags?: string[] | null;
  comment?: string | null;
}

export interface CreateExperimentInput {
  id?: string;
  name?: string;
  description?: string;
  metadata?: Record<string, unknown>;
  provenance?: ExperimentProvenance;
  runnerAttestation?: ExperimentRunnerAttestation;
  experimentSetId?: string;
  comparisonId?: string;
  variantId?: string;
  trialIndex?: number;
  datasetId: string | null;
  datasetVersion: number | null;
  agentVersion?: string;
  /**
   * Discriminator for the target this experiment runs against. `null` for
   * caller-driven ingestion experiments where the caller owns execution and
   * submits results; non-null whenever Mastra executes items (runner loop or
   * per-item `runExperimentItem`).
   */
  targetType: TargetType | null;
  targetId: string | null;
  /** Run-level scorer IDs pinned at create time. See {@link Experiment.scorerIds}. */
  scorerIds?: string[] | null;
  /** Stored-scorer versions pinned at create time. See {@link Experiment.scorerVersions}. */
  scorerVersions?: Record<string, string> | null;
  totalItems: number;
  /**
   * Multi-tenant organization/account scope. Should be hydrated from the parent
   * dataset on create so experiments inherit their dataset's tenancy bucket.
   */
  organizationId?: string | null;
  /**
   * Platform project scope. Pairs with {@link CreateExperimentInput.organizationId}
   * to form the (organizationId, projectId) tenancy bucket. Hydrated from the
   * parent dataset on create.
   */
  projectId?: string | null;
}

export interface UpdateExperimentInput {
  id: string;
  name?: string;
  description?: string;
  metadata?: Record<string, unknown>;
  status?: ExperimentStatus;
  totalItems?: number;
  succeededCount?: number;
  failedCount?: number;
  skippedCount?: number;
  startedAt?: Date;
  completedAt?: Date;
}

export interface AddExperimentResultInput {
  id?: string;
  experimentId: string;
  itemId: string;
  itemDatasetVersion: number | null;
  input: unknown;
  output: unknown | null;
  groundTruth: unknown | null;
  metadata?: Record<string, unknown> | null;
  error: { message: string; stack?: string; code?: string } | null;
  startedAt: Date;
  completedAt: Date;
  retryCount: number;
  /**
   * Zero-based repetition index. Defaults to `0`. See
   * {@link ExperimentResult.attempt} for the identity contract.
   */
  attempt?: number;
  traceId?: string | null;
  status?: ExperimentResultStatus | null;
  tags?: string[] | null;
  /**
   * Tool mock diagnostics for this item run. `null`/`undefined` both mean "no
   * report" (the item ran without tool mocks). A present report means the item
   * ran with mocks — see `served`/`unconsumed`/`liveCalls`/`failure`.
   */
  toolMockReport?: DatasetToolMockReport | null;
  /** Multi-tenant organization/account scope. Should be hydrated from the parent experiment on insert. */
  organizationId?: string | null;
  /** Platform project scope. Hydrated from the parent experiment on insert. */
  projectId?: string | null;
}

/**
 * Input for {@link ExperimentsStorage.upsertExperimentResult}. Identical to
 * {@link AddExperimentResultInput} minus the caller-supplied `id`: the row is
 * identified by the natural key `(experimentId, itemId, attempt)` instead.
 * Submitting the same key twice converges on a single row (last write wins),
 * which makes retried external submissions idempotent.
 */
export type UpsertExperimentResultInput = Omit<AddExperimentResultInput, 'id'>;

/**
 * Multi-tenant scoping filters for experiment queries. Mirrors
 * {@link DatasetTenancyFilters} so the experiments domain can be queried
 * within a tenancy bucket using the same shape.
 */
export interface ExperimentTenancyFilters {
  organizationId?: string;
  projectId?: string;
}

/**
 * Multi-tenant scoping filters for score queries. Mirrors
 * {@link DatasetTenancyFilters} so the scores domain can be queried
 * within a tenancy bucket using the same shape.
 */
export interface ScoreTenancyFilters {
  organizationId?: string;
  projectId?: string;
}

export interface ListScoresByScorerIdInput {
  scorerId: string;
  pagination: StoragePagination;
  entityId?: string;
  entityType?: string;
  source?: ScoringSource;
  filters?: ScoreTenancyFilters;
}

export interface ListScoresByRunIdInput {
  runId: string;
  pagination: StoragePagination;
  filters?: ScoreTenancyFilters;
}

export interface ListScoresByEntityIdInput {
  entityId: string;
  entityType: string;
  pagination: StoragePagination;
  filters?: ScoreTenancyFilters;
}

export interface ListScoresBySpanInput {
  traceId: string;
  spanId: string;
  pagination: StoragePagination;
  filters?: ScoreTenancyFilters;
}

export interface ListScoresByTraceInput {
  traceId: string;
  pagination: StoragePagination;
  filters?: ScoreTenancyFilters;
}

export interface ListExperimentsInput {
  datasetId?: string;
  targetType?: TargetType;
  targetId?: string;
  agentVersion?: string;
  status?: ExperimentStatus;
  experimentSetId?: string;
  comparisonId?: string;
  variantId?: string;
  trialIndex?: number;
  /** Multi-tenant scoping filters. See {@link ExperimentTenancyFilters}. */
  filters?: ExperimentTenancyFilters;
  pagination: StoragePagination;
  /** Sort order. Defaults to `createdAt DESC`. Ties are broken by `id ASC`. */
  orderBy?: ListOrderBy<ExperimentOrderByField>;
}

export interface ListExperimentsOutput {
  experiments: Experiment[];
  pagination: PaginationInfo;
}

export interface ListExperimentResultsInput {
  experimentId: string;
  traceId?: string;
  status?: ExperimentResultStatus;
  /** Return only results that have *all* of these tags. Empty/undefined disables the filter. */
  tags?: string[];
  /** Multi-tenant scoping filters. See {@link ExperimentTenancyFilters}. */
  filters?: ExperimentTenancyFilters;
  pagination: StoragePagination;
  /** Sort order. Defaults to `startedAt ASC` (execution order). Ties are broken by `id ASC`. */
  orderBy?: ListOrderBy<ExperimentResultOrderByField>;
}

export interface ListExperimentResultsOutput {
  results: ExperimentResult[];
  pagination: PaginationInfo;
}

export interface ExperimentReviewCounts {
  experimentId: string;
  total: number;
  needsReview: number;
  reviewed: number;
  complete: number;
}

// ============================================
// Favorites Storage Types
// ============================================

/**
 * Entity types that can be favorited.
 * Currently agents and skills; extend here when other entities opt in.
 */
export type StorageFavoriteEntityType = 'agent' | 'skill';

export const STORAGE_FAVORITE_ENTITY_TYPES = ['agent', 'skill'] as const satisfies readonly StorageFavoriteEntityType[];

/**
 * A single favorite row: one user favoriting one entity. Composite primary key is
 * `(userId, entityType, entityId)`. Idempotent — re-favoriting is a no-op.
 */
export interface StorageFavoriteType {
  /** Caller identifier (matches authorId conventions used elsewhere). */
  userId: string;
  /** Type of entity being favorited. */
  entityType: StorageFavoriteEntityType;
  /** ID of the entity being favorited. */
  entityId: string;
  /** Timestamp the favorite was created. */
  createdAt: Date;
}

/** Identifier for a favorite row, used by lookup and delete operations. */
export type StorageFavoriteKey = {
  userId: string;
  entityType: StorageFavoriteEntityType;
  entityId: string;
};

/**
 * Input to look up which entities in a candidate set are favorited by a given
 * user. Used to annotate list responses without N+1 queries.
 */
export type StorageIsFavoritedBatchInput = {
  userId: string;
  entityType: StorageFavoriteEntityType;
  entityIds: string[];
};

/** Input to list all entity IDs favorited by a given user, optionally scoped by entity type. */
export type StorageListFavoritesInput = {
  userId: string;
  entityType: StorageFavoriteEntityType;
};

/**
 * Input to remove all favorites for a given entity. Called by hard-delete handlers
 * so favorite rows do not orphan the deleted entity.
 */
export type StorageDeleteFavoritesForEntityInput = {
  entityType: StorageFavoriteEntityType;
  entityId: string;
};

/** Identity bucketing for a persisted tool provider connection row. */
export type StorageToolProviderConnectionScope = 'shared' | 'per-author' | 'caller-supplied';

/**
 * A persisted tool provider connection row. Stores a per-author, provider-agnostic
 * label so the UI can surface a stable name (e.g. "Work Gmail") for the same
 * `connectionId` across agents. Unique on `(authorId, providerId, connectionId)`.
 */
export interface StorageToolProviderConnection {
  /**
   * Author/owner the connection belongs to. `'default'` when auth is disabled.
   * Set to the shared bucket id when `scope === 'shared'`. When
   * `scope === 'caller-supplied'`, this is a host-app end-user identifier
   * forwarded via request context.
   */
  authorId: string;
  /** Tool provider id, e.g. `'composio'`. */
  providerId: string;
  /** Toolkit slug, e.g. `'gmail'`. */
  toolkit: string;
  /** Adapter-native connection identifier (e.g. Composio `ca_...`). */
  connectionId: string;
  /** User-supplied display label. `null` when the user hasn't named it yet. */
  label: string | null;
  /**
   * Identity bucketing. `'per-author'` is the default; `'shared'` makes the
   * row visible to all callers regardless of resolved authorId; `'caller-supplied'`
   * means `authorId` is a host-app end-user identifier forwarded via request context.
   */
  scope: StorageToolProviderConnectionScope;
  createdAt: Date;
  updatedAt: Date;
}

/** Input to upsert a tool provider connection row. Idempotent on `(authorId, providerId, connectionId)`. */
export type StorageUpsertToolProviderConnectionInput = {
  authorId: string;
  providerId: string;
  toolkit: string;
  connectionId: string;
  label: string | null;
  /** Defaults to `'per-author'` when omitted. */
  scope?: StorageToolProviderConnectionScope;
};

/** Lookup key for a single tool provider connection row. */
export type StorageToolProviderConnectionKey = {
  authorId: string;
  providerId: string;
  connectionId: string;
};

/** Input for listing tool provider connections, optionally scoped by author/provider/toolkit. */
export type StorageListToolProviderConnectionsInput = {
  /** Omit to list across all authors (admin cross-author listing). */
  authorId?: string;
  providerId?: string;
  toolkit?: string;
  /** Optional scope filter. Omit to list rows of any scope. */
  scope?: StorageToolProviderConnectionScope;
};

/** Input for deleting a single tool provider connection row. */
export type StorageDeleteToolProviderConnectionInput = {
  authorId: string;
  providerId: string;
  connectionId: string;
};
