import { describe, expect, it } from 'vitest';
import type { ModelReasoningOption } from '../model/gateways/base';
import { thinkingProviderOptions } from './thinking-provider-options';

describe('thinkingProviderOptions', () => {
  it('asks nothing when thinking is off or unset', () => {
    expect(thinkingProviderOptions('mastra/openai/gpt-5', 'off')).toBeUndefined();
    expect(thinkingProviderOptions('mastra/openai/gpt-5', undefined)).toBeUndefined();
  });

  it('sends Anthropic adaptive effort or a token budget by model', () => {
    expect(thinkingProviderOptions('anthropic/claude-sonnet-4-6', 'high')).toEqual({
      anthropic: { thinking: { type: 'adaptive', display: 'summarized' }, effort: 'high' },
    });
    expect(thinkingProviderOptions('anthropic/claude-sonnet-4-5', 'medium')).toEqual({
      anthropic: { thinking: { type: 'enabled', budgetTokens: 8192 } },
    });
    expect(thinkingProviderOptions('anthropic/claude-3-5-haiku', 'high')).toBeUndefined();
  });

  it('sends OpenAI reasoning effort and Google thinking config', () => {
    expect(thinkingProviderOptions('openai/gpt-5', 'low')).toEqual({ openai: { reasoningEffort: 'low' } });
    expect(thinkingProviderOptions('google/gemini-2.5-pro', 'high')?.google).toHaveProperty('thinkingConfig');
  });

  // Catalog entries as `getModelReasoningOptions` returns them for these models.
  const EFFORT: ModelReasoningOption[] = [{ type: 'effort', values: ['low', 'medium', 'high'] }];
  const EFFORT_TO_MAX: ModelReasoningOption[] = [{ type: 'effort', values: ['low', 'medium', 'high', 'max'] }];
  const BUDGET: ModelReasoningOption[] = [{ type: 'budget_tokens', min: 128, max: 32768 }];

  it.each([
    ['mastra/openai/gpt-5', EFFORT],
    ['mastra/anthropic/claude-sonnet-4-6', EFFORT_TO_MAX],
    ['mastra/google/gemini-2.5-pro', BUDGET],
    ['mastra/deepseek/deepseek-r1', EFFORT],
  ])('asks %s through the gateway in the OpenRouter format alone', (modelId, reasoningOptions) => {
    expect(thinkingProviderOptions(modelId, 'high', reasoningOptions)).toEqual({
      openrouter: { reasoning: { effort: 'high' } },
    });
  });

  // The live gateway answers `reasoning` on gpt-4o-mini with 403 no_eligible_route.
  it.each([
    ['its catalog entry lists without reasoning', []],
    ['the catalog does not list', undefined],
  ])('never asks the gateway to reason for a model %s', (_, reasoningOptions) => {
    for (const modelId of ['openai/gpt-4o-mini', 'anthropic/claude-9', 'google/gemma-3', 'deepseek/deepseek-chat']) {
      expect(thinkingProviderOptions(`mastra/${modelId}`, 'high', reasoningOptions)).toBeUndefined();
    }
  });

  it('asks the gateway for the closest effort the catalog entry lists', () => {
    expect(thinkingProviderOptions('mastra/anthropic/claude-sonnet-4-6', 'max', EFFORT_TO_MAX)).toEqual({
      openrouter: { reasoning: { effort: 'max' } },
    });
    expect(thinkingProviderOptions('mastra/openai/gpt-5', 'max', EFFORT)).toEqual({
      openrouter: { reasoning: { effort: 'high' } },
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
