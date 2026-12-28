/** The predicted next message the input offers dimmed after a reply; Tab fills it in. */
import { isUserAuthoredMessage } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/agent';
import { getThreadPromptSuggestion } from '@mastra/core/memory';
import type { CustomEditor } from './components/custom-editor.js';
import type { TuiSession } from './runtime.js';
import type { TUIState } from './state.js';

type PromptSuggestionState = Pick<TUIState, 'promptSuggestionsEnabled' | 'agentRunStartedAt' | 'pendingNewThread'> & {
  session: { thread: Pick<TuiSession['thread'], 'getId' | 'listActiveMessages' | 'getSetting'> };
  editor: Pick<CustomEditor, 'setPromptSuggestion'>;
};

/** Whether the input may offer a suggestion for `threadId`: suggestions are on, it is the open thread, and it is idle. */
function isIdleOnThread(state: PromptSuggestionState, threadId: string): boolean {
  // `/new` keeps the old thread's id until the first message creates the new thread.
  return (
    state.promptSuggestionsEnabled &&
    !state.pendingNewThread &&
    threadId === state.session.thread.getId() &&
    state.agentRunStartedAt === undefined
  );
}

/** How many of the latest messages to look through for the last one the user or the agent wrote. */
const RECENT_MESSAGES = 20;

/** Whether the user or the agent wrote it. Reminders, state and completion checks can follow a reply too. */
const isWrittenMessage = (message: MastraDBMessage): boolean =>
  isUserAuthoredMessage(message) || (message.role === 'assistant' && !message.content.metadata?.completionResult);

/**
 * Offers `suggestion` while its thread stays open and idle, until the user or the agent writes another message after
 * the one it follows.
 */
export async function showPromptSuggestion(
  state: PromptSuggestionState,
  suggestion: { threadId: string; text: string; afterMessageId: string },
): Promise<void> {
  if (!isIdleOnThread(state, suggestion.threadId)) return;
  const messages = await state.session.thread.listActiveMessages({ limit: RECENT_MESSAGES });
  if (!isIdleOnThread(state, suggestion.threadId)) return;
  if (messages.findLast(isWrittenMessage)?.id !== suggestion.afterMessageId) return;
  state.editor.setPromptSuggestion(suggestion.text);
}

/** Offers the suggestion saved on the open thread, when a thread is opened or resumed, under the same rules. */
export async function showSavedPromptSuggestion(state: PromptSuggestionState): Promise<void> {
  const threadId = state.session.thread.getId();
  if (!threadId || !isIdleOnThread(state, threadId)) return;
  const saved = getThreadPromptSuggestion({ mastra: await state.session.thread.getSetting({ key: 'mastra' }) });
  if (saved) await showPromptSuggestion(state, { ...saved, threadId });
}

export function clearPromptSuggestion(state: Pick<PromptSuggestionState, 'editor'>): void {
  state.editor.setPromptSuggestion(undefined);
}
