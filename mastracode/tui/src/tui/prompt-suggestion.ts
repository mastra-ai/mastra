/**
 * The predicted next message the input box offers after a reply. The agent writes it when a run
 * asks with `suggestNextPrompt`, saves it on the thread, and the session pushes it as a
 * `prompt_suggestion` event; the editor shows it dimmed and Tab fills it in.
 */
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

/** Offers `suggestion` while the thread stays idle and its last message is still the one the suggestion follows. */
async function offerWhileLatest(
  state: PromptSuggestionState,
  threadId: string,
  suggestion: { text: string; afterMessageId: string },
): Promise<void> {
  const [lastMessage] = await state.session.thread.listActiveMessages({ limit: 1 });
  if (!isIdleOnThread(state, threadId) || lastMessage?.id !== suggestion.afterMessageId) return;
  state.editor.setPromptSuggestion(suggestion.text);
}

/**
 * Offers a pushed suggestion in the input, shown whenever the input is empty. Dropped when
 * suggestions are off, it belongs to another thread, a new thread is pending, a run is active,
 * or a newer message follows the one it answers.
 */
export async function showPromptSuggestion(
  state: PromptSuggestionState,
  suggestion: { threadId: string; text: string; afterMessageId: string },
): Promise<void> {
  if (!isIdleOnThread(state, suggestion.threadId)) return;
  await offerWhileLatest(state, suggestion.threadId, suggestion);
}

/** Offers the suggestion saved on the open thread, when a thread is opened or resumed, under the same rules. */
export async function showSavedPromptSuggestion(state: PromptSuggestionState): Promise<void> {
  const threadId = state.session.thread.getId();
  if (!threadId || !isIdleOnThread(state, threadId)) return;
  const saved = getThreadPromptSuggestion({ mastra: await state.session.thread.getSetting({ key: 'mastra' }) });
  if (!saved || !isIdleOnThread(state, threadId)) return;
  await offerWhileLatest(state, threadId, saved);
}

/** Removes the shown suggestion. */
export function clearPromptSuggestion(state: Pick<PromptSuggestionState, 'editor'>): void {
  state.editor.setPromptSuggestion(undefined);
}
