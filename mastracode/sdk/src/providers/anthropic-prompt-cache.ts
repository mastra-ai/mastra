import * as coreProcessors from '@mastra/core/processors';
import type { ProcessInputStepArgs, ProcessLLMRequestArgs, Processor } from '@mastra/core/processors';

/**
 * TTL for the main agent's Anthropic prompt-cache breakpoints.
 * Observational memory's idle activation for Anthropic is set to the same value,
 * so buffered observations don't activate while the cache is still warm.
 */
export const ANTHROPIC_PROMPT_CACHE_TTL = '1h' as const;

/**
 * Which Anthropic prompt-cache breakpoints a model writes.
 *
 * - `conversation`: the last system message and the latest message, with
 *   {@link ANTHROPIC_PROMPT_CACHE_TTL}. For the main agent, whose next request
 *   extends the same conversation.
 * - `system`: the last system message only, with a 5-minute TTL. For background
 *   calls (observer, reflector, thread titles) that share instructions across
 *   calls but send different content each time, so caching the content is a
 *   write that is never read.
 */
export type AnthropicPromptCacheScope = 'conversation' | 'system';

// Read from the namespace: `@mastra/core` releases before 1.88 have no `AnthropicCacheProcessor`, and a named import
// of it would stop Mastra Code from loading on them.
const CoreAnthropicCacheProcessor = (coreProcessors as Partial<typeof coreProcessors>).AnthropicCacheProcessor;

/**
 * The main agent's Anthropic prompt-cache marks, with {@link ANTHROPIC_PROMPT_CACHE_TTL}, placed by core's
 * `AnthropicCacheProcessor`.
 *
 * Only native Anthropic Messages routes (`anthropic.messages`) are marked. The Mastra gateway's Chat Completions
 * routes keep their own layout: with a project key the gateway owns the cache, and with an organization key the
 * model's prompt-cache middleware marks it. With a `@mastra/core` that has no `AnthropicCacheProcessor`, it changes
 * nothing and the middleware's marks stay.
 */
export class MastraCodeAnthropicCacheProcessor implements Processor<'anthropic-cache'> {
  readonly id = 'anthropic-cache' as const;
  readonly name = 'Anthropic Cache';
  readonly #core = CoreAnthropicCacheProcessor && new CoreAnthropicCacheProcessor({ ttl: ANTHROPIC_PROMPT_CACHE_TTL });

  processInputStep(args: ProcessInputStepArgs) {
    return this.#core?.processInputStep(args);
  }

  processLLMRequest(args: ProcessLLMRequestArgs) {
    if (!args.apiProviderId?.split('.').includes('anthropic')) return undefined;
    return this.#core?.processLLMRequest(args);
  }
}
