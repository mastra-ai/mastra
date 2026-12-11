import type { MastraDBMessage } from '@mastra/core/agent/message-list';

/** A message the user is likely to send next, and the id of the thread message it follows. */
export type PromptSuggestion = { text: string; afterMessageId: string };

/** A suggestion pushed on a thread's live channel, which names its thread. */
export type ThreadPromptSuggestion = PromptSuggestion & { threadId: string };

export const PROMPT_SUGGESTION_CHUNK_TYPE = 'data-prompt-suggestion';

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

const readPromptSuggestion = (value: unknown): PromptSuggestion | undefined =>
  isRecord(value) && typeof value.text === 'string' && typeof value.afterMessageId === 'string'
    ? { text: value.text, afterMessageId: value.afterMessageId }
    : undefined;

/** The suggestion a thread keeps in `metadata.mastra.promptSuggestion`, read when the thread loads. */
export const threadPromptSuggestion = (metadata: unknown): PromptSuggestion | undefined =>
  isRecord(metadata) && isRecord(metadata.mastra) ? readPromptSuggestion(metadata.mastra.promptSuggestion) : undefined;

/** The `data` of a `data-prompt-suggestion` chunk; `undefined` when it isn't one. */
export const readPushedPromptSuggestion = (data: unknown): ThreadPromptSuggestion | undefined => {
  const suggestion = readPromptSuggestion(data);
  return suggestion && isRecord(data) && typeof data.threadId === 'string'
    ? { ...suggestion, threadId: data.threadId }
    : undefined;
};

/**
 * The suggestion to offer: only while no run is going and only right after the message it follows, so a suggestion
 * that arrives late or was saved before newer messages never shows. Whether the draft is empty is the composer's call.
 */
export const shownPromptSuggestion = ({
  suggestion,
  messages,
  isRunning,
}: {
  suggestion: PromptSuggestion | undefined;
  messages: MastraDBMessage[];
  isRunning: boolean;
}): string | undefined =>
  suggestion && !isRunning && messages.at(-1)?.id === suggestion.afterMessageId ? suggestion.text : undefined;
