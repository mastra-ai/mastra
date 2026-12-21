import type { AddDatasetItemParams, DatasetItemToolMock } from '@mastra/client-js';

export type ExpectedTrajectory = AddDatasetItemParams['expectedTrajectory'];

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isExpectedStep(step: unknown): boolean {
  if (!isRecord(step) || typeof step.name !== 'string') return false;

  return (
    step.stepType === undefined ||
    step.stepType === 'tool_call' ||
    step.stepType === 'mcp_tool_call' ||
    step.stepType === 'model_generation' ||
    step.stepType === 'agent_run' ||
    step.stepType === 'workflow_step' ||
    step.stepType === 'workflow_run' ||
    step.stepType === 'workflow_conditional' ||
    step.stepType === 'workflow_parallel' ||
    step.stepType === 'workflow_loop' ||
    step.stepType === 'workflow_sleep' ||
    step.stepType === 'workflow_wait_event' ||
    step.stepType === 'processor_run'
  );
}

export function isExpectedTrajectory(value: unknown): value is ExpectedTrajectory {
  if (value === undefined || value === null) return true;
  if (!isRecord(value)) return false;
  if (value.steps !== undefined && (!Array.isArray(value.steps) || !value.steps.every(isExpectedStep))) return false;
  if (
    value.ordering !== undefined &&
    value.ordering !== 'strict' &&
    value.ordering !== 'relaxed' &&
    value.ordering !== 'unordered'
  ) {
    return false;
  }
  if (value.allowRepeatedSteps !== undefined && typeof value.allowRepeatedSteps !== 'boolean') return false;
  if (value.noRedundantCalls !== undefined && typeof value.noRedundantCalls !== 'boolean') return false;
  if (value.maxSteps !== undefined && !Number.isInteger(value.maxSteps)) return false;
  if (value.maxTotalTokens !== undefined && !Number.isInteger(value.maxTotalTokens)) return false;
  if (value.maxTotalDurationMs !== undefined && typeof value.maxTotalDurationMs !== 'number') return false;
  if (value.maxRetriesPerTool !== undefined && !Number.isInteger(value.maxRetriesPerTool)) return false;
  if (value.blacklistedTools !== undefined && !isStringArray(value.blacklistedTools)) return false;
  if (
    value.blacklistedSequences !== undefined &&
    (!Array.isArray(value.blacklistedSequences) || !value.blacklistedSequences.every(isStringArray))
  ) {
    return false;
  }
  return true;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

/** A tool mock as the API takes it: the tool's name, the args it matches and the output it serves. */
export function isToolMock(value: unknown): value is DatasetItemToolMock {
  return (
    isRecord(value) &&
    typeof value.toolName === 'string' &&
    isRecord(value.args) &&
    'output' in value &&
    (value.matchArgs === undefined || value.matchArgs === 'strict' || value.matchArgs === 'ignore')
  );
}

export function isToolMocks(value: unknown): value is DatasetItemToolMock[] {
  return Array.isArray(value) && value.every(isToolMock);
}
