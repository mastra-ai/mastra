import type { ScorerRunInputForAgent, ScorerRunOutputForAgent } from '@mastra/core/evals';
import { getAssistantMessageFromRunOutput, getUserMessageFromRunInput } from '../utils';

/** An agent run carries message arrays; a workflow step hands over its own input and output values */
export function isAgentRun<TRun extends { input?: { inputMessages?: unknown }; output?: unknown }>(
  run: TRun,
): run is TRun & { input: ScorerRunInputForAgent; output: ScorerRunOutputForAgent } {
  return Array.isArray(run.input?.inputMessages) && Array.isArray(run.output);
}

// A workflow step can use any input and output shape, so fall back to the text of every value in it
function textOfValues(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (value && typeof value === 'object') return Object.values(value).map(textOfValues).join(' ');
  return '';
}

export function getStepInputText(input: unknown): string {
  return getUserMessageFromRunInput(input) || textOfValues(input);
}

export function getStepOutputText(output: unknown): string {
  return getAssistantMessageFromRunOutput(output) || textOfValues(output);
}
