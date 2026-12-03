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
  const OPENAI_EFFORT: ModelReasoningOption[] = [{ type: 'effort', values: ['minimal', 'low', 'medium', 'high'] }];
  const OPENAI_MAX_EFFORT: ModelReasoningOption[] = [
    { type: 'effort', values: ['low', 'medium', 'high', 'xhigh', 'max'] },
  ];
  const CLAUDE_ADAPTIVE: ModelReasoningOption[] = [
    { type: 'toggle' },
    { type: 'effort', values: ['low', 'medium', 'high', 'max'] },
    { type: 'budget_tokens', min: 1024 },
  ];
  const GEMINI_BUDGET: ModelReasoningOption[] = [{ type: 'budget_tokens', min: 128, max: 32768 }];

  // The gateway's chat endpoint reads only OpenRouter's `reasoning`; its Anthropic client reads the native key.
  it('also asks a Gateway-routed OpenAI, Anthropic or Google model that can reason in the OpenRouter format', () => {
    expect(thinkingProviderOptions('mastra/openai/gpt-5', 'low', OPENAI_EFFORT)).toEqual({
      openai: { reasoningEffort: 'low' },
      openrouter: { reasoning: { effort: 'low' } },
    });
    expect(thinkingProviderOptions('mastra/anthropic/claude-sonnet-4-6', 'high', CLAUDE_ADAPTIVE)).toEqual({
      anthropic: { thinking: { type: 'adaptive', display: 'summarized' }, effort: 'high' },
      openrouter: { reasoning: { effort: 'high' } },
    });
    expect(thinkingProviderOptions('mastra/google/gemini-2.5-pro', 'high', GEMINI_BUDGET)?.openrouter).toEqual({
      reasoning: { effort: 'high' },
    });
    expect(thinkingProviderOptions('mastra/anthropic/claude-3-5-haiku', 'high')).toBeUndefined();
  });

  // The live gateway answers `reasoning` on gpt-4o-mini with 403 no_eligible_route.
  it('never asks the gateway to reason for a model its catalog entry lists without reasoning', () => {
    expect(thinkingProviderOptions('mastra/openai/gpt-4o-mini', 'high', [])?.openrouter).toBeUndefined();
    expect(thinkingProviderOptions('mastra/deepseek/deepseek-chat', 'high', [])).toBeUndefined();
  });

  it('asks a Gateway-routed OpenAI, Anthropic or Google model only natively without a catalog entry', () => {
    expect(thinkingProviderOptions('mastra/openai/gpt-5', 'low')).toEqual({ openai: { reasoningEffort: 'low' } });
  });

  // The gateway's chat effort tops out at `xhigh`; the native options keep `max` for clients that read them.
  it('asks a Gateway-routed model for at most xhigh in the OpenRouter format', () => {
    expect(thinkingProviderOptions('mastra/anthropic/claude-sonnet-4-6', 'max', CLAUDE_ADAPTIVE)).toEqual({
      anthropic: { thinking: { type: 'adaptive', display: 'summarized' }, effort: 'max' },
      openrouter: { reasoning: { effort: 'xhigh' } },
    });
    expect(thinkingProviderOptions('mastra/openai/gpt-6.2-sol', 'max', OPENAI_MAX_EFFORT)).toEqual({
      openai: { reasoningEffort: 'max' },
      openrouter: { reasoning: { effort: 'xhigh' } },
    });
    expect(thinkingProviderOptions('mastra/deepseek/deepseek-r1', 'max')).toEqual({
      openrouter: { reasoning: { effort: 'xhigh' } },
    });
  });

  it('uses the OpenRouter format for other Gateway-routed models', () => {
    expect(thinkingProviderOptions('mastra/deepseek/deepseek-r1', 'medium')).toEqual({
      openrouter: { reasoning: { effort: 'medium' } },
    });
  });
});
