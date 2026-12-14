/**
 * The predicted next message the input box offers after a reply. The agent writes it with its
 * `promptSuggestions` model once a run ends and the session pushes it as a `prompt_suggestion`
 * event; the editor shows it dimmed and Tab fills it in.
 */
import type { CustomEditor } from './components/custom-editor.js';
import type { TuiSession } from './runtime.js';
import type { TUIState } from './state.js';

type PromptSuggestionState = Pick<TUIState, 'promptSuggestionsEnabled' | 'agentRunStartedAt' | 'pendingNewThread'> & {
  session: { thread: Pick<TuiSession['thread'], 'getId'> };
  editor: Pick<CustomEditor, 'setPromptSuggestion'>;
};

/**
 * Offers a pushed suggestion in the input, shown whenever the input is empty. Dropped when
 * suggestions are off, it belongs to another thread, a new thread is pending, or a run is active.
 */
export function showPromptSuggestion(
  state: PromptSuggestionState,
  suggestion: { threadId: string; text: string },
): void {
  if (!state.promptSuggestionsEnabled) return;
  // `/new` keeps the old thread's id until the first message creates the new thread.
  if (state.pendingNewThread || suggestion.threadId !== state.session.thread.getId()) return;
  if (state.agentRunStartedAt !== undefined) return;
  state.editor.setPromptSuggestion(suggestion.text);
}

/** Removes the shown suggestion. */
export function clearPromptSuggestion(state: Pick<PromptSuggestionState, 'editor'>): void {
  state.editor.setPromptSuggestion(undefined);
}
