import type { WorkflowStepStartGuard } from '@mastra/core/storage';
import type { StepResult, WorkflowRunState } from '@mastra/core/workflows';

/**
 * A step result written by a guarded continuation: the given result, keeping the stored
 * metadata it doesn't override, and marked so the continuation doesn't start again.
 */
export function continuedResult(
  stored: { metadata?: Record<string, any> } | undefined,
  given: StepResult<any, any, any, any>,
): StepResult<any, any, any, any> {
  return { ...given, metadata: { ...stored?.metadata, ...given.metadata, __continuationStarted: true } };
}

/**
 * The predecessor result a start guard retires along with the step it starts: only while the
 * stored predecessor is still the successful occurrence the guard continues from.
 */
export function retiredPreviousStep(
  context: WorkflowRunState['context'],
  stepId: string,
  startGuard: WorkflowStepStartGuard | undefined,
): [string, StepResult<any, any, any, any>] | undefined {
  const previous = startGuard?.previousStep;
  if (!previous || previous.stepId === stepId) return undefined;
  const stored = context[previous.stepId] as StepResult<any, any, any, any> | undefined;
  if (stored?.status !== 'success' || stored.metadata?.startedBy !== previous.eventId) return undefined;
  return [previous.stepId, continuedResult(stored, previous.result)];
}
