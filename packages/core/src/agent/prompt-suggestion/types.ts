import type { ProviderOptions } from '../../llm/model/provider-options';
import type { MastraModelConfig } from '../../llm/model/shared.types';
import type { DynamicArgument } from '../../types';

/**
 * Settings for predicting the user's next message, the text a chat composer can offer as a
 * one-key shortcut once the agent has replied. Pass `true` on the `suggestNextPrompt` run option
 * for the defaults. Settings passed on a run itself don't reach another process or a resume after a
 * tool approval: those use the settings in the agent's `defaultOptions`.
 */
export interface PromptSuggestionsConfig<TRequestContext extends Record<string, any> | unknown = unknown> {
  /**
   * Model that writes the suggestion. `'auto'`, the default, picks a low-cost model from the
   * provider of the run's model, such as `anthropic/claude-haiku-5-5` for an Anthropic one, and calls
   * it with the same credentials. It uses the run's own model when no such model is known, or when
   * that model is an AI SDK instance or has a custom endpoint, which may not serve another one.
   */
  model?: DynamicArgument<'auto' | MastraModelConfig, TRequestContext>;
  /** System prompt for the suggestion call. Replaces the built-in prompt. */
  instructions?: DynamicArgument<string, TRequestContext>;
  /**
   * Provider options for the suggestion call. By default the call asks the model to think as
   * little as it can; set this to change that.
   */
  providerOptions?: ProviderOptions;
  /** Most recent conversation turns (a user message or an agent reply) the model reads. Defaults to 12. */
  lastTurns?: number;
  /** Longest suggestion, in characters, that is returned. Longer ones are discarded. Defaults to 200. */
  maxLength?: number;
}

/** A predicted next message for a thread. */
export interface PromptSuggestion {
  /** The message the user is predicted to send next. */
  text: string;
  /**
   * ID of the stored message the suggestion follows: the agent's latest reply. Signals such as a goal
   * reminder may be stored after it. Once the user or the agent wrote a newer message, it is out of date.
   */
  afterMessageId: string;
}

/**
 * A run's `suggestNextPrompt` over the agent's default: settings the run passes win and the others
 * keep the default's, `true` keeps them all, `false` turns suggestions off and unset keeps the
 * default. One level deep, so a run's `model` never picks up the key of the default's.
 */
export function mergeSuggestNextPrompt(
  callValue: boolean | PromptSuggestionsConfig | undefined,
  defaultValue: boolean | PromptSuggestionsConfig | undefined,
): boolean | PromptSuggestionsConfig | undefined {
  if (callValue === undefined) return defaultValue;
  if (callValue === false || typeof defaultValue !== 'object') return callValue;
  return callValue === true ? defaultValue : { ...defaultValue, ...callValue };
}

/** The settings a merged `suggestNextPrompt` suggests with, or `undefined` when suggestions are off. */
export function resolveSuggestNextPrompt(
  value: boolean | PromptSuggestionsConfig | undefined,
): PromptSuggestionsConfig | undefined {
  return value === true ? {} : value || undefined;
}
