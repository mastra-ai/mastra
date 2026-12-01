import {
  getAssistantMessageFromRunOutput,
  getTextContentFromMastraDBMessage,
  getUserMessageFromRunInput,
  isScorerRunOutputForAgent as isStoredMessageList,
} from '../utils';

/**
 * An agent run's output is a list of stored messages, also across every turn of a multi-turn run, whose input
 * is the first turn's text; a workflow step hands over its own output value, even a list of records with a role
 */
export function isAgentRun(run: { output?: unknown }): boolean {
  return isStoredMessageList(run.output);
}

/** Text of an agent run's input messages, or of any other input such as a workflow step's or a multi-turn run's */
export function getInputText(input: unknown): string {
  const inputMessages = (input as { inputMessages?: unknown } | null | undefined)?.inputMessages;
  if (isStoredMessageList(inputMessages)) {
    return inputMessages.map(m => getTextContentFromMastraDBMessage(m)).join(', ');
  }
  // A multi-turn run's first turn can itself be a list of messages
  return getUserMessageFromRunInput(Array.isArray(input) ? { messages: input } : input) || textOfValues(input);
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
