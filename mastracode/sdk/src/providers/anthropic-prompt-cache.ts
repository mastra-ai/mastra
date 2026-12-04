import * as coreProcessors from '@mastra/core/processors';
import type { InputProcessor } from '@mastra/core/processors';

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

/**
 * The main agent's Anthropic cache processor, as a list to spread into its input processors.
 * Empty with a `@mastra/core` that predates `AnthropicCacheProcessor` (the 1.88.0 prereleases
 * published before it): the namespace read leaves Mastra Code loading there, where a named import
 * would fail at link time, and the prompt-cache middleware's marks stay.
 */
export function anthropicCacheProcessors(): InputProcessor[] {
  const { AnthropicCacheProcessor } = coreProcessors as Partial<typeof coreProcessors>;
  return AnthropicCacheProcessor ? [new AnthropicCacheProcessor({ ttl: ANTHROPIC_PROMPT_CACHE_TTL })] : [];
}
