import { RequestContext } from '@mastra/core/request-context';
import { describe, expect, it } from 'vitest';

import { OBSERVATIONAL_MEMORY_DEFAULTS } from '../constants';
import { resolveDefaultGeminiThinking } from '../gemini-thinking-defaults';

const observationDefaults = OBSERVATIONAL_MEMORY_DEFAULTS.observation.providerOptions;
const reflectionDefaults = OBSERVATIONAL_MEMORY_DEFAULTS.reflection.providerOptions;

describe('resolveDefaultGeminiThinking', () => {
  it('sends a thinking level, not a budget, to the default Gemini 3 model', () => {
    expect(
      resolveDefaultGeminiThinking(observationDefaults, 'observation', OBSERVATIONAL_MEMORY_DEFAULTS.observation.model),
    ).toEqual({ google: { thinkingConfig: { thinkingLevel: 'low' } } });
    expect(
      resolveDefaultGeminiThinking(reflectionDefaults, 'reflection', OBSERVATIONAL_MEMORY_DEFAULTS.reflection.model),
    ).toEqual({ google: { thinkingConfig: { thinkingLevel: 'low' } } });
  });

  it('keeps the previous token budgets for Gemini 2.x models', () => {
    expect(resolveDefaultGeminiThinking(observationDefaults, 'observation', 'google/gemini-2.5-flash')).toEqual({
      google: { thinkingConfig: { thinkingBudget: 215 } },
    });
    expect(resolveDefaultGeminiThinking(reflectionDefaults, 'reflection', 'mastra/google/gemini-2.5-flash')).toEqual({
      google: { thinkingConfig: { thinkingBudget: 1024 } },
    });
  });

  it('recognizes Gemini 2.x language model objects and dynamic models', () => {
    expect(
      resolveDefaultGeminiThinking(observationDefaults, 'observation', {
        provider: 'google.generative-ai',
        modelId: 'gemini-2.5-flash',
      }),
    ).toEqual({ google: { thinkingConfig: { thinkingBudget: 215 } } });
    expect(
      resolveDefaultGeminiThinking(
        reflectionDefaults,
        'reflection',
        () => 'google/gemini-2.5-flash',
        new RequestContext(),
      ),
    ).toEqual({ google: { thinkingConfig: { thinkingBudget: 1024 } } });
  });

  it('never changes provider options the user set', () => {
    const custom = { google: { thinkingConfig: { thinkingBudget: 0 } } };
    expect(resolveDefaultGeminiThinking(custom, 'observation', 'google/gemini-2.5-flash')).toBe(custom);
    expect(resolveDefaultGeminiThinking(custom, 'observation', 'google/gemini-3.8-flash')).toBe(custom);
  });
});
