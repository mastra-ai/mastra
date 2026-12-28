import type { MastraDBMessage } from '@mastra/core/agent/message-list';

// Written out here, not imported: this package also accepts versions of `@mastra/core` that don't have the type.
/** The message a user is likely to send next in a thread. */
export interface PromptSuggestion {
  text: string;
  /** ID of the agent's reply it follows. */
  afterMessageId: string;
}

/** A suggestion pushed on a thread's live channel, which names its thread. */
export type ThreadPromptSuggestion = PromptSuggestion & { threadId: string };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** The suggestion in data the server sent; `undefined` when it holds none. */
export const readPromptSuggestion = (value: unknown): PromptSuggestion | undefined =>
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

/** Whether the user or the agent wrote it. Reminders, state and completion checks can follow a reply too. */
const isWrittenMessage = ({ role, content }: Pick<MastraDBMessage, 'role' | 'content'>): boolean => {
  if (role !== 'signal') return !content.metadata?.completionResult;
  const signal = content.metadata?.signal;
  return isRecord(signal) && (signal.type === 'user' || signal.type === 'user-message');
};

/**
 * The suggestion to offer: only while no run is going and only until the user or the agent writes another message
 * after the one it follows, so a late or outdated suggestion never shows. Whether the draft is empty is the
 * composer's call.
 */
export const shownPromptSuggestion = ({
  suggestion,
  messages,
  isRunning,
}: {
  suggestion: PromptSuggestion | undefined;
  /** The thread's messages, oldest first. */
  messages: readonly Pick<MastraDBMessage, 'id' | 'role' | 'content'>[];
  isRunning: boolean;
}): string | undefined =>
  suggestion && !isRunning && messages.findLast(isWrittenMessage)?.id === suggestion.afterMessageId
    ? suggestion.text
    : undefined;
