import { describe, expect, it } from 'vitest';
import { leastThinkingProviderOptions, thinkingProviderOptions } from './thinking-provider-options';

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

  it('uses the OpenRouter format for other Gateway-routed models', () => {
    expect(thinkingProviderOptions('mastra/deepseek/deepseek-r1', 'medium')).toEqual({
      openrouter: { reasoning: { effort: 'medium' } },
    });
  });

  it.each(['xhigh', 'max'] as const)('lowers %s to the highest effort the provider accepts', level => {
    expect(thinkingProviderOptions('snowflake-cortex/openai-gpt-5', level)).toEqual({
      snowflakeCortex: { reasoningEffort: 'high' },
    });
    expect(thinkingProviderOptions('snowflake-cortex/claude-sonnet-4-5', level)).toEqual({
      snowflakeCortex: { reasoning: { effort: 'high' } },
    });
    expect(thinkingProviderOptions('groq/openai/gpt-oss-120b', level)).toEqual({ groq: { reasoningEffort: 'high' } });
  });
});

describe('leastThinkingProviderOptions', () => {
  it('asks OpenAI for the lowest effort the model lists', () => {
    const lunaEfforts = [{ type: 'effort' as const, values: ['none', 'low', 'medium', 'high'] }];
    expect(leastThinkingProviderOptions('openai/gpt-6-luna', lunaEfforts)).toEqual({
      openai: { reasoningEffort: 'none' },
    });
    const gpt5Efforts = [{ type: 'effort' as const, values: ['minimal', 'low', 'medium', 'high'] }];
    expect(leastThinkingProviderOptions('mastra/openai/gpt-5', gpt5Efforts)).toEqual({
      openai: { reasoningEffort: 'minimal' },
    });
  });

  it('turns Gemini thinking down to its lowest level, or off when a budget model can switch it off', () => {
    const levels = [{ type: 'effort' as const, values: ['minimal', 'low', 'medium', 'high'] }];
    expect(leastThinkingProviderOptions('google/gemini-3.5-flash-lite', levels)).toEqual({
      google: { thinkingConfig: { thinkingLevel: 'minimal' } },
    });
    const switchable = [{ type: 'toggle' as const }, { type: 'budget_tokens' as const, min: 512, max: 24576 }];
    expect(leastThinkingProviderOptions('google/gemini-2.5-flash-lite', switchable)).toEqual({
      google: { thinkingConfig: { thinkingBudget: 0 } },
    });
    const alwaysOn = [{ type: 'budget_tokens' as const, min: 128, max: 32768 }];
    expect(leastThinkingProviderOptions('google/gemini-2.5-pro', alwaysOn)).toEqual({
      google: { thinkingConfig: { thinkingBudget: 128 } },
    });
  });

  it('sends nothing to models that only think when asked, or have no known control', () => {
    const haiku = [{ type: 'toggle' as const }, { type: 'effort' as const, values: ['low', 'medium', 'high'] }];
    expect(leastThinkingProviderOptions('anthropic/claude-haiku-5-5', haiku)).toBeUndefined();
    expect(leastThinkingProviderOptions('openai/gpt-4.1', [])).toBeUndefined();
    expect(leastThinkingProviderOptions('openai/unknown-model', undefined)).toBeUndefined();
  });
});
