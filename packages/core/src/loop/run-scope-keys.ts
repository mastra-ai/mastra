/**
 * Typed {@link RunScopeKey} registry for the agentic loop + execution workflows.
 *
 * The agentic engine runs as evented workflow steps. Step input/output schemas
 * cross the wire (storage snapshots, `UnixSocketPubSub` frames), so they MUST
 * stay JSON-safe — see `serialization-invariants.test.ts`. Non-serializable
 * runtime state (live class instances, function closures, abort controllers,
 * stream transports) lives on the per-run `RunScope` held by `Mastra` instead.
 *
 * Each key here mirrors one slot on the legacy `StreamInternal` (`_internal`)
 * bag. During the migration, `loop.ts` hydrates the scope from `_internal`
 * before any step runs; step factories then prefer `scope.get(KEY)` and fall
 * back to `_internal` for the rare test path that constructs a step factory
 * directly without going through `loop()`.
 */

import type { IdGenerator, LanguageModelRequestMetadata, ModelMessage, ToolSet } from '@internal/ai-sdk-v5';
import type { SaveQueueManager } from '../agent/save-queue';
import type { PendingSignalListener, CreatedAgentSignal } from '../agent/signals';
import type { AgentBackgroundConfig, BackgroundTaskManager, BackgroundTaskManagerConfig } from '../background-tasks';
import { createRunScopeKey } from '../mastra/run-scope';
import type { MastraMemory, MemoryConfigInternal } from '../memory';
import type { LanguageModelUsage, ProviderMetadata, StreamTransportRef } from '../stream/types';
import type { ToolPayloadTransformPolicy } from '../tools';
import type { Workspace } from '../workspace/workspace';
import type { EagerToolExecutionCoordinator } from './workflows/agentic-execution/eager-tool-execution';

// --- Identity / clock injectors --------------------------------------------

export const NOW_KEY = createRunScopeKey<() => number>('loop:now');
export const GENERATE_ID_KEY = createRunScopeKey<IdGenerator>('loop:generateId');
export const CURRENT_DATE_KEY = createRunScopeKey<() => Date>('loop:currentDate');

// --- Persistence / memory ---------------------------------------------------

export const SAVE_QUEUE_MANAGER_KEY = createRunScopeKey<SaveQueueManager>('loop:saveQueueManager');
export const MEMORY_KEY = createRunScopeKey<MastraMemory>('loop:memory');
/** Whether `MEMORY_KEY` resolves to the same store on resume, so snapshots may reference recalled messages. */
export const FIXED_MEMORY_KEY = createRunScopeKey<boolean>('loop:fixedMemory');
export const MEMORY_CONFIG_KEY = createRunScopeKey<MemoryConfigInternal>('loop:memoryConfig');
export const THREAD_ID_KEY = createRunScopeKey<string>('loop:threadId');
export const RESOURCE_ID_KEY = createRunScopeKey<string>('loop:resourceId');
export const THREAD_EXISTS_KEY = createRunScopeKey<boolean>('loop:threadExists');

// --- Step-local tool/workspace mutations -----------------------------------

export const STEP_TOOLS_KEY = createRunScopeKey<ToolSet>('loop:stepTools');
export const STEP_ACTIVE_TOOLS_KEY = createRunScopeKey<string[]>('loop:stepActiveTools');
export const STEP_WORKSPACE_KEY = createRunScopeKey<Workspace>('loop:stepWorkspace');
export const TOOL_APPROVAL_VERDICTS_KEY = createRunScopeKey<Map<string, boolean>>('loop:toolApprovalVerdicts');
/**
 * Usage of the current model step. A suspended step emits no `step-finish`, so the first
 * suspension chunk of the step carries (and consumes) this usage instead.
 */
export const STEP_USAGE_KEY = createRunScopeKey<LanguageModelUsage | undefined>('loop:stepUsage');
/** Provider metadata of the current model step, carried and consumed like {@link STEP_USAGE_KEY}. */
export const STEP_PROVIDER_METADATA_KEY = createRunScopeKey<ProviderMetadata | undefined>('loop:stepProviderMetadata');
export const STEP_MODEL_MESSAGES_KEY = createRunScopeKey<ModelMessage[]>('loop:stepModelMessages');
export const UPSTREAM_ERROR_MODEL_KEY = createRunScopeKey<{ error: Error; provider: string; modelId: string }>(
  'loop:upstreamErrorModel',
);
/**
 * Response message the current step is writing into. A signal or a retry rotates the id
 * mid-iteration, so tool-emitted data chunks must use this instead of the run-level id.
 */
export const STEP_RESPONSE_MESSAGE_ID_KEY = createRunScopeKey<string>('loop:stepResponseMessageId');
/** Latest provider request for local durable callers only; never serialized with a step. */
export const LOCAL_MODEL_REQUEST_KEY = createRunScopeKey<LanguageModelRequestMetadata>('loop:localModelRequest');
export const EAGER_TOOL_EXECUTION_KEY = createRunScopeKey<EagerToolExecutionCoordinator>('loop:eagerToolExecution');

// --- Delegation / bail flags -----------------------------------------------

export const DELEGATION_BAILED_KEY = createRunScopeKey<boolean>('loop:delegationBailed');

// --- Stream transport / background tasks -----------------------------------

export const TRANSPORT_REF_KEY = createRunScopeKey<StreamTransportRef>('loop:transportRef');
export const BACKGROUND_TASK_MANAGER_KEY = createRunScopeKey<BackgroundTaskManager>('loop:backgroundTaskManager');
export const AGENT_BACKGROUND_CONFIG_KEY = createRunScopeKey<AgentBackgroundConfig>('loop:agentBackgroundConfig');
export const BACKGROUND_TASK_MANAGER_CONFIG_KEY = createRunScopeKey<BackgroundTaskManagerConfig>(
  'loop:backgroundTaskManagerConfig',
);
export const SKIP_BG_TASK_WAIT_KEY = createRunScopeKey<boolean>('loop:skipBgTaskWait');

// --- Signal drain / echoes -------------------------------------------------

export const DRAIN_PENDING_SIGNALS_KEY =
  createRunScopeKey<(runId: string, scope?: 'pending' | 'pre-run') => CreatedAgentSignal[]>('loop:drainPendingSignals');
export const SUBSCRIBE_PENDING_SIGNALS_KEY =
  createRunScopeKey<(runId: string, listener: PendingSignalListener) => () => void>('loop:subscribePendingSignals');
export const RETURN_UNANSWERED_SIGNALS_KEY =
  createRunScopeKey<(runId: string, signals: readonly CreatedAgentSignal[]) => void>('loop:returnUnansweredSignals');
export const INITIAL_SIGNAL_ECHOES_KEY = createRunScopeKey<CreatedAgentSignal[]>('loop:initialSignalEchoes');

// --- Tool payload transform ------------------------------------------------

export const TOOL_PAYLOAD_TRANSFORM_KEY = createRunScopeKey<ToolPayloadTransformPolicy>('loop:toolPayloadTransform');
export const TOOL_SCHEMA_COMPAT_KEY = createRunScopeKey<boolean>('loop:toolSchemaCompat');

export const CONTINUATION_STOP_CAUSE_KEY = createRunScopeKey<
  import('./shared/continuation-core').ContinuationStopCause | undefined
>('loop:continuationStopCause');

export const DELEGATION_FAILURE_KEY =
  createRunScopeKey<import('../observability/types').SpanTermination>('loop:delegationFailure');

/**
 * Usage of the step whose error ends the run, set before `onError` is called: that step's usage
 * reaches the run's total only after `onError` returns.
 */
export const FAILED_STEP_USAGE_KEY = createRunScopeKey<LanguageModelUsage>('loop:failedStepUsage');
