import { afterEach, describe, expect, it, vi } from 'vitest';

// `@mastra/code-sdk` accepts the `@mastra/core` 1.88.0 prereleases published before `AnthropicCacheProcessor`.
// With such a core installed, Mastra Code must still load and leave the prompt to the prompt-cache middleware.
describe('anthropicCacheProcessors with a core that has no AnthropicCacheProcessor', () => {
  afterEach(() => {
    vi.doUnmock('@mastra/core/processors');
    vi.resetModules();
  });

  it('loads and returns no processor', async () => {
    vi.resetModules();
    vi.doMock('@mastra/core/processors', async importOriginal => {
      // An ES module namespace reads a missing export as undefined; vitest's mock would throw on it instead.
      return {
        ...(await importOriginal<typeof import('@mastra/core/processors')>()),
        AnthropicCacheProcessor: undefined,
      };
    });

    const { anthropicCacheProcessors } = await import('../anthropic-prompt-cache.js');

    expect(anthropicCacheProcessors()).toEqual([]);
  });

  it('builds the core processor when core has it', async () => {
    const { anthropicCacheProcessors } = await import('../anthropic-prompt-cache.js');

    const processors = anthropicCacheProcessors();

    expect(processors.map(p => p.id)).toEqual(['anthropic-cache']);
  });
});
