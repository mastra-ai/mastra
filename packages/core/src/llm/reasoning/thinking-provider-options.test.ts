import { describe, expect, it } from 'vitest';
import { thinkingProviderOptions } from './thinking-provider-options';

describe('thinkingProviderOptions', () => {
  it('asks nothing when thinking is off or unset', () => {
    expect(thinkingProviderOptions('mastra/openai/gpt-5', 'off')).toBeUndefined();
    expect(thinkingProviderOptions('mastra/openai/gpt-5', undefined)).toBeUndefined();
  });

  it('sends Anthropic adaptive effort or a token budget by model', () => {
    expect(thinkingProviderOptions('mastra/anthropic/claude-sonnet-4-6', 'high')).toEqual({
      anthropic: { thinking: { type: 'adaptive', display: 'summarized' }, effort: 'high' },
    });
    expect(thinkingProviderOptions('anthropic/claude-sonnet-4-5', 'medium')).toEqual({
      anthropic: { thinking: { type: 'enabled', budgetTokens: 8192 } },
    });
    expect(thinkingProviderOptions('anthropic/claude-3-5-haiku', 'high')).toBeUndefined();
  });

  it('sends OpenAI reasoning effort and Google thinking config', () => {
    expect(thinkingProviderOptions('mastra/openai/gpt-5', 'low')).toEqual({ openai: { reasoningEffort: 'low' } });
    expect(thinkingProviderOptions('google/gemini-2.5-pro', 'high')?.google).toHaveProperty('thinkingConfig');
  });

  it('sends Snowflake Cortex reasoning effort under its own options key', () => {
    expect(thinkingProviderOptions('snowflake-cortex/openai-gpt-5', 'high')).toEqual({
      'snowflake-cortex': { reasoningEffort: 'high' },
    });
  });

  it('sends no reasoning effort for Claude models on Snowflake Cortex', () => {
    expect(thinkingProviderOptions('snowflake-cortex/claude-opus-4-6', 'high')).toBeUndefined();
  });

  it('uses the OpenRouter format for other Gateway-routed models', () => {
    expect(thinkingProviderOptions('mastra/deepseek/deepseek-r1', 'medium')).toEqual({
      openrouter: { reasoning: { effort: 'medium' } },
    });
  });
});
