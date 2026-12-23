/**
 * Durable Agent Module
 *
 * This module provides durable execution patterns for AI agents with
 * resumable streams. If a client disconnects and reconnects, they can
 * receive missed events from the cache.
 *
 * ## Execution engines
 *
 * - `new Agent({ ..., durable: { executionEngine: 'default' } })` - Local execution with resumable streams
 * - `new Agent({ ..., durable: { executionEngine: 'evented' } })` - Built-in evented workflow engine (fire-and-forget)
 * - `createInngestAgent({ agent, inngest })` - Inngest durable execution (from @mastra/inngest)
 *
 * ## Class Hierarchy
 *
 * - `DurableAgent` extends `Agent` - Base durable agent with resumable streams
 * - `EventedAgent` extends `DurableAgent` - Fire-and-forget execution
 * - `InngestAgent` extends `DurableAgent` - Inngest-powered execution (from @mastra/inngest)
 *
 * ## Features
 *
 * 1. **Resumable Streams**: Events are cached, allowing reconnection without missing data
 * 2. **Pluggable Cache**: Use InMemoryServerCache (default) or custom backends (Redis, etc.)
 * 3. **Cache Inheritance**: Durable agents inherit cache from Mastra if not explicitly provided
 * 4. **Durable Execution**: Run agentic loops on workflow engines (Inngest, evented, etc.)
 * 5. **Crash Recovery**: In-flight runs persist their state; a fresh process over the
 *    same storage can resume them via `recover(runId)` / `recoverActiveRuns()`
 *
 * @example Basic usage with resumable streams
 * ```typescript
 * import { Agent } from '@mastra/core/agent';
 *
 * const agent = new Agent({
 *   id: 'my-agent',
 *   name: 'My Agent',
 *   instructions: 'You are a helpful assistant',
 *   model: 'openai/gpt-6.2-sol',
 *   durable: { executionEngine: 'default' },
 * });
 *
 * const mastra = new Mastra({ agents: { myAgent: agent }, storage });
 *
 * const stream = await agent.stream('Hello!');
 * const text = await stream.text;
 * ```
 *
 * @example Custom cache backend (e.g., Redis)
 * ```typescript
 * import { RedisServerCache } from '@mastra/redis';
 * import Redis from 'ioredis';
 *
 * const agent = new Agent({
 *   ...config,
 *   durable: {
 *     executionEngine: 'default',
 *     cache: new RedisServerCache({ client: new Redis('redis://...') }),
 *   },
 * });
 * ```
 *
 * @example Cache inheritance from Mastra
 * ```typescript
 * const mastra = new Mastra({
 *   cache: new RedisServerCache({ client: new Redis('redis://...') }),
 *   agents: {
 *     // Inherits the Redis cache from Mastra
 *     myAgent: new Agent({ ...config, durable: { executionEngine: 'default' } }),
 *   },
 * });
 * ```
 */

// Main factory function for durable agents with resumable streams
export {
  createDurableAgent,
  isDurableAgent,
  isLocalDurableAgent, // Backwards compatibility alias
  type CreateDurableAgentOptions,
  type LocalDurableAgent, // Backwards compatibility alias
} from './create-durable-agent';

// DurableAgent class (base class for durable agents)
export { DurableAgent } from './durable-agent';
export type { DurableAgentConfig, DurableAgentStreamOptions, DurableAgentStreamResult } from './types';
export { applyReservedMemoryContextKeys } from '../helpers';

// EventedAgent class (extends DurableAgent with fire-and-forget execution)
export { EventedAgent, isEventedAgentClass, type EventedAgentConfig } from './evented-agent';

// Evented Agent factory
export { createEventedAgent, isEventedAgent, type CreateEventedAgentOptions } from './create-evented-agent';

// Stream until idle (durable variant)
export {
  runDurableStreamUntilIdle,
  runResumeDurableStreamUntilIdle,
  type DurableStreamUntilIdleDeps,
} from './durable-stream-until-idle';
export {
  getRunStreamSlot,
  getScopeStreamSlot,
  untilIdleHandlesBackgroundTask,
} from '../../loop/shared/stream-until-idle-helpers';

// Preparation utilities
export { prepareForDurableExecution, type PreparationOptions, type PreparationResult } from './preparation';
export { persistDurableRunInput } from './persist-run-input';
export { validateModelTimeoutSettings } from '../../llm/model/model-settings';

// Run registry for non-serializable state
export {
  RunRegistry,
  ExtendedRunRegistry,
  globalRunRegistry,
  getRunRegistryEntry,
  getLiveRunRequestContext,
  setRunRegistryEntry,
  deleteRunRegistryEntry,
  takeRunScorerInstances,
  type ExtendedRunRegistryEntry,
} from './run-registry';

// Shared resumeGenerate argument normalization (Agent order + deprecated runId-first order)
export { normalizeResumeGenerateArgs } from './utils/resume-generate-args';

// Lets shared test suites simulate a process crash
export { DURABLE_CONTEXT_SEGMENT_KEY } from './run-registry';
export { __resetExecutionFencesForTests } from './execution-fence';
// Lets shared test suites hold a cold build until every step meant to share it is waiting for it
export { __coldBuildWaitersForTests } from './run-registry';

// Shared thread-stream runtime, so durable-agent integrations outside core
// (e.g. @mastra/inngest) can register their runs the same way DurableAgent does.
export { agentThreadStreamRuntime } from '../thread-stream-runtime';

// Per-segment abort controller, shared with durable-agent integrations outside core
export { createRunAbortController, type RunAbortController } from './run-abort';

// Run bus + replay cache resolution, shared with durable-agent integrations outside core
export { AgentStreamBus } from '../streams/bus';

// Step-finish response message diffs, shared with durable-agent integrations outside core
export { diffResponseMessages, type ResponseMessagesCursor } from '../streams/response-messages';

// Stream adapter for pubsub-based streaming
export {
  createDurableAgentStream,
  emitChunkEvent,
  emitStepStartEvent,
  emitStepFinishEvent,
  emitFinishEvent,
  emitErrorEvent,
  emitAbortEvent,
  emitSuspendedEvent,
  durableFinishEvent,
  durableReportModel,
  durableReportSteps,
  durableStepFinishEvent,
  type DurableStreamAdapterOptions as StreamAdapterOptions,
  type DurableStreamAdapterResult as StreamAdapterResult,
} from './stream-adapter';

// Detach an observer's fullStream subscription when its consumer stops reading,
// shared with durable-agent integrations outside core
export { detachFullStreamOnEnd } from './observe-full-stream';

// Constants
export {
  AGENT_STREAM_TOPIC,
  AGENT_CONTROL_TOPIC,
  AgentStreamEventTypes,
  AgentControlEventTypes,
  DURABLE_STOP_WHEN_ERROR_ID,
  DurableAgentDefaults,
  DurableStepIds,
} from './constants';
export {
  publishAbortRequest,
  requestAcknowledgedAbort,
  subscribeToAbortRequests,
  ensureRemoteAbortListener,
  readRunDeadline,
  RUN_DEADLINE_KEY,
} from './abort-transport';
export type { RunDeadline } from './abort-transport';

// Types
export type {
  // Serializable types for workflow state
  SerializableToolMetadata,
  SerializableModelConfig,
  SerializableDurableState,
  SerializableDurableOptions,
  SerializableModelSettings,
  DurableAgenticWorkflowInput,
  // Step I/O types
  DurableLLMStepOutput,
  DurableToolCallInput,
  DurableToolCallOutput,
  DurableAgenticExecutionOutput,
  DurableAgenticLoopOutput,
  // Event types
  AgentStreamEventType,
  AgentStreamEvent,
  AgentChunkEventData,
  AgentStepFinishEventData,
  DurableAgentStepFinishResult,
  AgentFinishEventData,
  AgentErrorEventData,
  AgentSuspendedEventData,
  // Registry types
  RunRegistryEntry,
  DurableStepContext,
} from './types';

// Utility functions for serialization
export {
  createWorkflowInput,
  serializeToolsMetadata,
  serializeModelConfig,
  serializeDurableState,
  serializeDurableOptions,
} from './utils/serialize-state';

// Utility functions for runtime resolution
export {
  resolveRuntimeDependencies,
  rebuildRunToolsFromMastra,
  resolveModel,
  resolveInternalState,
  resolveTool,
  restoreRequestContext,
  toolRequiresApproval,
  type ResolvedRuntimeDependencies,
  type ResolveRuntimeOptions,
  type RebuiltRunTools,
} from './utils/resolve-runtime';
export {
  fireDurableAbortHooks,
  fireDurableErrorHooks,
  fireDurableFinishHooks,
  fireDurableStepFinishHooks,
  recordCompletedStepsUsage,
} from './utils/fire-run-hooks';
export { loadCheckpointScopeGrant } from './utils/checkpoint-scope-grant';
export {
  callerReportCallbacks,
  callOwnedOptions,
  restoreRunDefaults,
  runOptionSources,
  type RunOptionSources,
} from './utils/run-defaults';
export { checkDurableCallOptions } from './call-options';

// Workflow creation
export {
  createDurableAgenticWorkflow,
  runDurableFinishSideEffects,
  type DurableAgenticWorkflowOptions,
  type DurableFinishSideEffectsOptions,
  type DurableFinishSideEffectsResult,
} from './workflows';

// Workflow steps (for advanced customization)
export {
  createDurableBackgroundTaskCheckStep,
  createDurableLLMExecutionStep,
  createDurableToolCallStep,
  createDurableLLMMappingStep,
  createDurableIsTaskCompleteStep,
  createDurableGoalStep,
} from './workflows/steps';

// Shared workflow utilities
export {
  executeDurableAgentScorers,
  loadRunStoredMessages,
  modelConfigSchema,
  modelListEntrySchema,
  accumulatedUsageSchema,
  durableAgenticOutputSchema,
  baseDurableAgenticInputSchema,
  baseIterationStateSchema,
  calculateAccumulatedUsage,
  buildStepRecord,
  createBaseIterationStateUpdate,
  resolveDurableToolCallConcurrency,
} from './workflows/shared';
export type {
  ExecuteDurableAgentScorersParams,
  BaseIterationState,
  AccumulatedUsage,
  IterationStateUpdateInput,
  StepRecord,
} from './workflows/shared';

// Deprecated pre-unification tool-execution helpers, kept so the public
// surface stays additive at patch level. Removed in v2.
export { executeDurableToolCalls } from './workflows/deprecated-tool-execution';
export type { ToolExecutionContext, ToolExecutionError } from './workflows/deprecated-tool-execution';

// Snapshot pruning hook shared with external durable engines (e.g. Inngest)
export { pruneAgentLoopSnapshot } from '../../loop/workflows/prune-snapshot';

// Shared runtime outcome classification for external durable engines.
export { endRunSpansWithError } from './run-registry';
/** @internal The span pair a resumed or recovered execution reports under, shared with external durable engines. */
export {
  carrySegmentSpans,
  endFailedSegmentSpans,
  liveSegmentSpan,
  segmentEndedBySuspension,
  segmentSpanData,
  type SegmentSpanData,
} from './segment-spans';
/** @internal Runtime instrumentation helpers. */
export { agentLoopTermination, executionFailureTermination } from '../../loop/shared/execution-outcome';
