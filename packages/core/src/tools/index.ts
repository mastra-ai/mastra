/** Docs for this @mastra/core version are bundled at node_modules/@mastra/core/dist/docs/SKILL.md. Read it before guessing APIs from these types. */

export * from './tool';
export * from './types';
export * from './ui-types';
export { getTransformedToolPayload, hasTransformedToolPayload } from './payload-transform';
export { isProviderDefinedTool, isProviderTool, isVercelTool } from './toolchecks';
export { ToolStream } from './stream';
export {
  type ValidationError,
  getValidationIssuePaths,
  isValidationError,
  validateToolInput,
  validateToolOutput,
} from './validation';
export * from './code-mode';
export { askUserTool, formatQuestionAnswer } from './builtin/ask-user';
export type { AskUserAnswer, AskUserOption, AskUserSelectionMode, AskUserSuspendPayload } from './builtin/ask-user';
export { webFetchTool } from './builtin/web-fetch';
export { webSearchTool } from './builtin/web-search';
export { submitPlanTool } from './builtin/submit-plan';
export type { SubmitPlanResumeData, SubmitPlanSuspendPayload } from './builtin/submit-plan';
export {
  taskWriteTool,
  taskUpdateTool,
  taskCompleteTool,
  taskCheckTool,
  assignTaskIds,
  summarizeTaskCheck,
  formatTaskListResult,
  demoteExtraInProgress,
  hasMultipleInProgress,
  getTasksFromRequestContext,
  TASKS_REQUEST_CONTEXT_KEY,
  TASKS_STATE_ID,
  TASK_STATE_TYPE,
} from './builtin/task-tools';
export type {
  TaskItem,
  TaskItemInput,
  TaskItemSnapshot,
  TaskCheckSummary,
  TaskCheckResult,
} from './builtin/task-tools';
export { TaskStateProcessor } from './builtin/task-state-processor';

// The goal built-in lives under `agent/goal`; these are re-exported here to
// preserve the public `@mastra/core/tools` surface (e.g. `DEFAULT_GOAL_JUDGE_PROMPT`).
export {
  GoalStateProcessor,
  GOAL_STATE_ID,
  GOAL_STATE_TYPE,
  DEFAULT_GOAL_JUDGE_PROMPT,
  DEFAULT_GOAL_MAX_RUNS,
  resolveGoalStore,
  resolveEffectiveGoalSettings,
  readObjective,
  writeObjective,
  clearObjective,
  GOAL_REQUEST_CONTEXT_KEY,
  getObjectiveFromRequestContext,
  type EffectiveGoalSettings,
  type AgentGoalConfigDefaults,
} from '../agent/goal';
