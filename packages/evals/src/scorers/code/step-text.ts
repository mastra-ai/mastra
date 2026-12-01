import type { ScorerRunInputForAgent } from '@mastra/core/evals';
import {
  getAssistantMessageFromRunOutput,
  getTextContentFromMastraDBMessage,
  getUserMessageFromRunInput,
} from '../utils';

/**
 * An agent run's output is a list of messages, also across every turn of a multi-turn run, whose input is
 * the first turn's text; a workflow step hands over its own output value
 */
export function isAgentRun(run: { output?: unknown }): boolean {
  return (
    Array.isArray(run.output) &&
    run.output.length > 0 &&
    run.output.every(
      m => typeof m === 'object' && m !== null && typeof (m as { role?: unknown }).role === 'string' && 'content' in m,
    )
  );
}

/** Text of an agent run's input messages, or of any other input such as a workflow step's or a multi-turn run's */
export function getInputText(input: unknown): string {
  const messages = (input as Partial<ScorerRunInputForAgent> | null | undefined)?.inputMessages;
  return Array.isArray(messages)
    ? messages.map(m => getTextContentFromMastraDBMessage(m)).join(', ')
    : getUserMessageFromRunInput(input) || textOfValues(input);
}

// A workflow step can use any input and output shape, so fall back to the text of every value in it
function textOfValues(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (value && typeof value === 'object') return Object.values(value).map(textOfValues).join(' ');
  return '';
}

export function getStepOutputText(output: unknown): string {
  return getAssistantMessageFromRunOutput(output) || textOfValues(output);
}
