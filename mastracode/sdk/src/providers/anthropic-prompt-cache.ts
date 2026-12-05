import * as coreProcessors from '@mastra/core/processors';
import type { AnthropicCacheScope, InputProcessor } from '@mastra/core/processors';
import type { LanguageModelMiddleware } from 'ai';

/**
 * TTL for the main agent's Anthropic prompt-cache breakpoints.
 * Observational memory's idle activation for Anthropic is set to the same value,
 * so buffered observations don't activate while the cache is still warm.
 */
export const ANTHROPIC_PROMPT_CACHE_TTL = '1h' as const;

export type AnthropicPromptCacheScope = 'conversation' | 'system';

/**
 * An Anthropic cache processor for one kind of agent, or `undefined` with a `@mastra/core` that predates
 * `AnthropicCacheProcessor` (the 1.88.0 prereleases published before it). The namespace read keeps Mastra Code
 * loading there, where a named import would fail at link time.
 *
 * - `conversation`: agents whose next request extends the same conversation (the main agent, subagents, the goal
 *   judge), with {@link ANTHROPIC_PROMPT_CACHE_TTL}.
 * - `system`: the observer and reflector, which share instructions across calls but send different content each
 *   time, so they cache the system prompt only, for 5 minutes.
 */
export function createAnthropicCacheProcessor({ scope = 'conversation' }: { scope?: AnthropicCacheScope } = {}):
  | InputProcessor
  | undefined {
  const { AnthropicCacheProcessor } = coreProcessors as Partial<typeof coreProcessors>;
  return (
    AnthropicCacheProcessor &&
    new AnthropicCacheProcessor(scope === 'system' ? { ttl: '5m', scope } : { ttl: ANTHROPIC_PROMPT_CACHE_TTL, scope })
  );
}

const withoutCacheMark = <T extends { providerOptions?: Record<string, any> }>(item: T): T => {
  const anthropic = item.providerOptions?.anthropic;
  if (!anthropic || (!('cacheControl' in anthropic) && !('cache_control' in anthropic))) return item;
  const { cacheControl: _cacheControl, cache_control: _cache_control, ...rest } = anthropic;
  return { ...item, providerOptions: { ...item.providerOptions, anthropic: rest } };
};

/**
 * Drops Anthropic cache marks from the prompt's messages and parts. For a route whose server rewrites the prompt and
 * owns the cache layout, where marks placed on the prompt Mastra Code sent would land on the wrong blocks.
 * Marks on tools and request-level caching are left as the caller set them.
 */
export const dropPromptCacheMarksMiddleware: LanguageModelMiddleware = {
  specificationVersion: 'v4',
  transformParams: async ({ params }) => ({
    ...params,
    prompt: params.prompt.map(message => {
      const marked = withoutCacheMark(message);
      return Array.isArray(marked.content)
        ? ({ ...marked, content: marked.content.map(part => withoutCacheMark(part)) } as typeof message)
        : marked;
    }),
  }),
};
