import { afterEach, describe, expect, it, vi } from 'vitest';

// `@mastra/code-sdk` accepts `@mastra/core` releases from before `AnthropicCacheProcessor`. With such a core installed,
// Mastra Code must still load, and its cache processor must leave the prompt to the prompt-cache middleware.
describe('MastraCodeAnthropicCacheProcessor with a core that has no AnthropicCacheProcessor', () => {
  afterEach(() => {
    vi.doUnmock('@mastra/core/processors');
    vi.resetModules();
  });

  it('loads and leaves every request unchanged', async () => {
    vi.resetModules();
    vi.doMock('@mastra/core/processors', async importOriginal => {
      // An ES module namespace reads a missing export as undefined; vitest's mock would throw on it instead.
      return {
        ...(await importOriginal<typeof import('@mastra/core/processors')>()),
        AnthropicCacheProcessor: undefined,
      };
    });

    const { MastraCodeAnthropicCacheProcessor } = await import('../anthropic-prompt-cache.js');
    const processor = new MastraCodeAnthropicCacheProcessor();
    const prompt = [
      { role: 'system' as const, content: 'You are a coding agent.' },
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] },
    ];

    expect(processor.id).toBe('anthropic-cache');
    expect(processor.processInputStep({ state: {} } as never)).toBeUndefined();
    expect(
      processor.processLLMRequest({ prompt, apiProviderId: 'anthropic.messages', state: {} } as never),
    ).toBeUndefined();
  });
});
