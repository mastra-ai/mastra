import * as coreProcessors from '@mastra/core/processors';
import type { InputProcessor, ProcessLLMRequestArgs } from '@mastra/core/processors';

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
 * The main agent's Anthropic cache processor, or `undefined` with a `@mastra/core` that predates
 * `AnthropicCacheProcessor` (the 1.88.0 prereleases published before it). The namespace read keeps
 * Mastra Code loading there, where a named import would fail at link time; the prompt-cache
 * middleware's marks stay.
 *
 * `skipCall` is asked before each model call; when it says yes, that call goes out without the processor's marks.
 * The processor is built once per request and reused across fallback hops, which can change the route.
 */
export function createAnthropicCacheProcessor(
  skipCall?: (args: ProcessLLMRequestArgs) => Promise<boolean>,
): InputProcessor | undefined {
  const { AnthropicCacheProcessor } = coreProcessors as Partial<typeof coreProcessors>;
  const processor = AnthropicCacheProcessor && new AnthropicCacheProcessor({ ttl: ANTHROPIC_PROMPT_CACHE_TTL });
  if (!processor || !skipCall) return processor;
  return {
    id: processor.id,
    processInputStep: args => processor.processInputStep(args),
    processLLMRequest: async args => ((await skipCall(args)) ? undefined : processor.processLLMRequest(args)),
  };
}
