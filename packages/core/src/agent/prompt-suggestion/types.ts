import type { ProviderOptions } from '../../llm/model/provider-options';
import type { MastraModelConfig } from '../../llm/model/shared.types';
import type { RequestContext } from '../../request-context';
import type { DynamicArgument } from '../../types';

/**
 * Settings for predicting the user's next message, the text a chat composer can offer as a
 * one-key shortcut once the agent has replied. Pass `true` on `AgentConfig.promptSuggestions`
 * for the defaults.
 */
export interface PromptSuggestionsConfig<TRequestContext extends Record<string, any> | unknown = unknown> {
  /**
   * Model that writes the suggestion. `'auto'`, the default, picks a low-cost model from the
   * provider of the agent's model, such as `anthropic/claude-haiku-5-5` for an Anthropic agent,
   * and falls back to the agent's own model when no such model is known or the agent's model was
   * built with its own client or credentials.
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
  maxMessages?: number;
  /** Longest suggestion, in characters, that is returned. Longer ones are discarded. Defaults to 200. */
  maxLength?: number;
}

/** A predicted next message for a thread. */
export interface PromptSuggestion {
  /** The message the user is predicted to send next. */
  text: string;
  /** ID of the stored message the suggestion follows: the agent's latest reply. */
  afterMessageId: string;
}

export interface SuggestNextPromptOptions {
  /** Thread whose conversation the suggestion continues. */
  threadId: string;
  /** Owner of the thread. When given, a thread owned by another resource gets no suggestion. */
  resourceId?: string;
  requestContext?: RequestContext;
  /** Stops waiting for the suggestion. The model call itself stops once no caller waits for it. */
  abortSignal?: AbortSignal;
}
