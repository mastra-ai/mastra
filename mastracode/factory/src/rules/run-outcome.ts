import type { ComputeStateSignalArgs } from '@mastra/core/processors';

import { reportedPhaseOutcome } from '../boards/phase-outcomes.js';
import type { Card } from '../storage/domains/work-items/base.js';

const OUTCOME_TOOL = 'factory_report_outcome';

type RunStep = ComputeStateSignalArgs['steps'][number];
type RunStepPart = RunStep['content'][number];

function isOutcomeToolPart(part: RunStepPart): part is Extract<RunStepPart, { toolName: string }> {
  return 'toolName' in part && part.toolName === OUTCOME_TOOL;
}

/**
 * A failed call reaches a step as a result whose output is an error, or as a `tool-error` part.
 * The step types a result's output as the tool's own value; here it is the stored model output.
 */
function isFailedToolCallPart(part: RunStepPart): boolean {
  if (part.type === 'tool-error') return true;
  if (part.type !== 'tool-result') return false;
  const output = (part.output as { type?: unknown } | null | undefined)?.type;
  return output === 'error-text' || output === 'error-json';
}

/**
 * The call of the phase's exit tool that reported the card's outcome on its current visit, when
 * one did. A phase that ends with its exit tool (Work's Review ends with the review it publishes)
 * records its outcome from that call, never through factory_report_outcome.
 */
function exitCallOf(item: Card): string | undefined {
  const reported = reportedPhaseOutcome(item, item.stages[0]!);
  return reported?.exitTool !== undefined ? reported.toolCallId : undefined;
}

/**
 * Whether the run in progress has already reported an outcome: a factory_report_outcome call, or
 * the exit tool call the card recorded its outcome from. Only the steps of this run count: a later
 * turn (a re-requested review, or a person disputing a finding) starts with none. A step can reach
 * here without its tool results, so the call counts too, unless it failed.
 */
export function reportedOutcomeThisRun(steps: RunStep[], item: Card): boolean {
  const exitCall = exitCallOf(item);
  const reports = (part: RunStepPart): part is Extract<RunStepPart, { toolName: string }> =>
    isOutcomeToolPart(part) ||
    ('toolName' in part && exitCall !== undefined && 'toolCallId' in part && part.toolCallId === exitCall);
  return steps.some(step => {
    const parts = step.content.filter(reports);
    const failed = new Set(parts.filter(isFailedToolCallPart).map(part => part.toolCallId));
    return parts.some(part => !failed.has(part.toolCallId));
  });
}
