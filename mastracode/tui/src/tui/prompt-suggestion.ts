/**
 * The predicted next message the input box offers after a reply. The agent writes it with its
 * `promptSuggestions` model; the editor shows it dimmed and Tab fills it in.
 */
import type { CustomEditor } from './components/custom-editor.js';
import type { TuiSession } from './runtime.js';
import type { TUIState } from './state.js';

type PromptSuggestionState = Pick<
  TUIState,
  'promptSuggestionsEnabled' | 'promptSuggestionAbort' | 'agentRunStartedAt'
> & {
  session: Pick<TuiSession, 'suggestNextPrompt'>;
  editor: Pick<CustomEditor, 'getText' | 'setPromptSuggestion'>;
};

/**
 * Asks for a suggestion for the current thread, replacing any request still waiting. A result is
 * dropped when the request was cancelled, a run has started, or the person typed in the meantime.
 */
export function requestPromptSuggestion(state: PromptSuggestionState): void {
  cancelPromptSuggestion(state);
  if (!state.promptSuggestionsEnabled || state.editor.getText().length > 0) return;
  const abort = new AbortController();
  state.promptSuggestionAbort = abort;
  const stale = () => state.promptSuggestionAbort !== abort || abort.signal.aborted;
  state.session.suggestNextPrompt({ abortSignal: abort.signal }).then(
    suggestion => {
      if (stale()) return;
      state.promptSuggestionAbort = undefined;
      if (!suggestion || state.agentRunStartedAt !== undefined || state.editor.getText().length > 0) return;
      state.editor.setPromptSuggestion(suggestion.text);
    },
    () => {
      // A suggestion is optional: a failed or unsupported request leaves the input as it was.
      if (!stale()) state.promptSuggestionAbort = undefined;
    },
  );
}

/** Stops a waiting request and removes the shown suggestion. */
export function cancelPromptSuggestion(state: PromptSuggestionState): void {
  state.promptSuggestionAbort?.abort();
  state.promptSuggestionAbort = undefined;
  state.editor.setPromptSuggestion(undefined);
}
