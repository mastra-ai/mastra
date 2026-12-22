/**
 * The choices of a prompt that waits for an answer (a tool approval, a plan approval, a sandbox access
 * request, an ask_user question with options), drawn in the prompt slot in place of the input, like pi's
 * `showSelector` (`coding-agent/src/modes/interactive/interactive-mode.ts`). The prompt itself (the tool
 * card, the plan, the question) stays in the chat; only what you pick from opens where the input is, so it
 * follows the same layout rule as every other menu.
 */
import type { Component } from '@earendil-works/pi-tui';

import type { MenuChrome } from './menu-chrome.js';

/** A prompt in the chat whose choices are answered in the prompt slot. */
export interface InlinePrompt {
  /** The rows to pick from (options, or the key shortcuts and what they do). */
  renderChoices(width: number): string[];
  handleInput(data: string): void;
  /** Answered, cancelled or dismissed: the choices close. */
  readonly settled: boolean;
  /** Whether Ctrl+E belongs to the prompt; otherwise it reaches the input's handler (expand the tool row). */
  handlesExpand?(): boolean;
}

export class PromptChoices implements Component, MenuChrome {
  constructor(
    readonly prompt: InlinePrompt,
    private readonly options: {
      /** Keys the input handles while a prompt waits (Ctrl+C to interrupt, Ctrl+E to expand the tool row). */
      passToInput: (data: string) => void;
      /** Called once the prompt settles. */
      close: () => void;
    },
  ) {}

  /** No search: letters and Space belong to the prompt's shortcuts and lists. */
  menuFilterTarget(): undefined {
    return undefined;
  }

  invalidate(): void {}

  render(width: number): string[] {
    return this.prompt.renderChoices(width);
  }

  handleInput(data: string): void {
    const expandsRow = data === '\x05' && !this.prompt.handlesExpand?.();
    if (data === '\x03' || expandsRow) this.options.passToInput(data);
    else this.prompt.handleInput(data);
    if (this.prompt.settled) this.options.close();
  }
}
