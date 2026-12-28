/** Docs for this @mastra/core version are bundled at node_modules/@mastra/core/dist/docs/SKILL.md. Read it before guessing APIs from these types. */

export { TripWire } from './trip-wire';
export { MessageList, convertMessages, aiV5ModelMessageToV2PromptMessage, TypeDetector } from './message-list';
export type { OutputFormat } from './message-list';
export * from './types';
export type { AgentStreamsConfig } from './streams/types';
export type {
  RunHooks,
  RunHookEvent,
  RunHookUsage,
  RunHookToolCall,
  RunHookToolResult,
  RunStepFinishEvent,
  RunFinishEvent,
  RunErrorEvent,
  RunSuspendEvent,
  RunTitleGeneratedEvent,
  RunAbortEvent,
} from './run-hooks';
export * from './signals';
export * from '../signals/signal-provider';
export * from '../signals/webhook-signal-provider';
export {
  AGENT_SCHEDULE_PREFIX,
  WORKFLOW_SCHEDULE_PREFIX,
  ScheduleInputSchema,
  ScheduleOutputSchema,
  Schedules,
  toAgentSchedule,
  toWorkflowSchedule,
  toScheduleView,
  type ScheduleInput,
  type ScheduleOutput,
  type ScheduleRunStatus,
  type AgentSchedule,
  type WorkflowSchedule,
  type AnySchedule,
  type CreateScheduleInput,
  type CreateAgentScheduleInput,
  type CreateWorkflowScheduleInput,
  type UpdateScheduleInput,
  type UpdateAgentScheduleInput,
  type UpdateWorkflowScheduleInput,
  type ListSchedulesFilter,
} from '../schedules';
export * from './agent';
export { mergeAgentPersona } from './merge-persona';
export type { AgentPersona } from './merge-persona';
export { getGoalActivityDurationMs } from './goal';
export type { PromptSuggestion, PromptSuggestionsConfig } from './prompt-suggestion';
export { PROMPT_SUGGESTION_AUTO_MODELS } from './prompt-suggestion';
export { DEFAULT_TOOL_DECLINE_REASON, resolveDeclineReason } from './tool-approval';
export * from './utils';
export * from './fs-routing';

// Note: DurableAgent is NOT re-exported here to avoid circular dependencies.
// Import from '@mastra/core/agent/durable' instead:
//   import { DurableAgent } from '@mastra/core/agent/durable';

export type {
  AgentExecutionOptions,
  AgentExecutionOptionsBase,
  AgentStreamOutput,
  InnerAgentExecutionOptions,
  MultiPrimitiveExecutionOptions,
  // Delegation hook types
  DelegationStartContext,
  DelegationStartResult,
  OnDelegationStartHandler,
  DelegationCompleteContext,
  DelegationCompleteResult,
  OnDelegationCompleteHandler,
  DelegationHookError,
  DelegationConfig,
  MessageFilterContext,
  /** @deprecated Use MessageFilterContext instead */
  MessageFilterContext as ContextFilterContext,
  // Iteration hook types
  IterationCompleteContext,
  IterationCompleteResult,
  OnIterationCompleteHandler,
  // IsTaskComplete types (supervisor stream/generate)
  StreamIsTaskCompleteConfig,
  IsTaskCompleteConfig,
  IsTaskCompleteRunResult,
  // Completion types (network)
  CompletionConfig,
  CompletionRunResult,
  // Network options
  NetworkOptions,
  NetworkRoutingConfig,
} from './agent.types';

export type { SubAgent, SubAgentGenerateResult, SubAgentStreamResult } from './subagent';
export { isAgentCompatible } from './subagent';

export type { MastraLanguageModel, MastraLegacyLanguageModel } from '../llm/model/shared.types';
