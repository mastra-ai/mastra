/**
 * Opens the choices of a prompt that waits in the chat (tool approval, plan approval, sandbox access,
 * ask_user) in the prompt slot, in place of the input. Every such prompt opens through here, so it follows
 * the composer's one layout rule (see prompt-slot.ts) like any other menu.
 */
import { PromptChoices } from './components/prompt-choices.js';
import type { InlinePrompt } from './components/prompt-choices.js';
import type { MastraTUI } from './prompt-slot.js';
import type { TUIState } from './state.js';

type PromptState = Pick<TUIState, 'ui' | 'editor' | 'inlinePromptChoices'>;

export function openPromptChoices(state: PromptState, prompt: InlinePrompt): void {
  if (state.inlinePromptChoices.has(prompt) || prompt.settled) return;
  const choices = new PromptChoices(prompt, {
    passToInput: data => state.editor.handleInput(data),
    close: () => closePromptChoices(state, prompt),
  });
  // The app's prompt slot; a TUI without one (tests) shows the choices as a pop-up.
  const slot = (state.ui as Partial<MastraTUI>).promptSlot;
  const handle = slot ? slot.open(choices) : state.ui.showOverlay(choices);
  state.inlinePromptChoices.set(prompt, () => handle.hide());
}

/** Closes the prompt's choices (answered, cancelled, or retracted from outside); the input comes back. */
export function closePromptChoices(state: PromptState, prompt: InlinePrompt): void {
  const close = state.inlinePromptChoices.get(prompt);
  if (!close) return;
  state.inlinePromptChoices.delete(prompt);
  close();
  state.ui.requestRender();
}

/** Closes every open prompt's choices, e.g. when Ctrl+C dismisses the pending prompts. */
export function closeAllPromptChoices(state: PromptState): void {
  for (const prompt of [...state.inlinePromptChoices.keys()]) closePromptChoices(state, prompt);
}
