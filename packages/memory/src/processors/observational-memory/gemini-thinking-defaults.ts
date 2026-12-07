import type { InputProcessor } from '@mastra/core/processors';

import { OBSERVATIONAL_MEMORY_DEFAULTS } from './constants';
import type { ProviderOptions } from './types';

/**
 * Thinking budgets the built-in defaults send to Gemini 2.x models, which take a token
 * budget and reject `thinkingLevel`. Gemini 3 and later get the `thinkingLevel` from
 * `OBSERVATIONAL_MEMORY_DEFAULTS`, since Google deprecated `thinkingBudget` for them.
 */
const GEMINI_2_THINKING_BUDGETS = { observation: 215, reflection: 1024 } as const;

type ThinkingConfig = { thinkingBudget?: number; thinkingLevel?: string; [key: string]: unknown };

/**
 * Adjust the default Gemini thinking options for the model a step actually runs on.
 * It runs for every model attempt, so dynamic models and fallback lists are covered.
 *
 * - Gemini 2.x gets the token budget instead of the default thinking level.
 * - A thinking budget set on a fallback entry wins over the default thinking level,
 *   since Google rejects requests that send both.
 */
function createGeminiThinkingDefaultsProcessor(phase: 'observation' | 'reflection'): InputProcessor {
  return {
    id: `om-gemini-thinking-defaults-${phase}`,
    processInputStep({ model, providerOptions }) {
      const google = providerOptions?.google as Record<string, unknown> | undefined;
      const thinkingConfig = google?.thinkingConfig as ThinkingConfig | undefined;
      if (!google || !thinkingConfig?.thinkingLevel) return;

      const modelName = String(model.modelId ?? '')
        .split('/')
        .pop()
        ?.toLowerCase();
      let next: ThinkingConfig | undefined;
      if (modelName?.startsWith('gemini-2')) {
        const { thinkingLevel: _level, ...rest } = thinkingConfig;
        next = { ...rest, thinkingBudget: thinkingConfig.thinkingBudget ?? GEMINI_2_THINKING_BUDGETS[phase] };
      } else if (thinkingConfig.thinkingBudget !== undefined) {
        const { thinkingLevel: _level, ...rest } = thinkingConfig;
        next = rest;
      }
      if (!next) return;
      return { providerOptions: { ...providerOptions, google: { ...google, thinkingConfig: next } } as any };
    },
  };
}

/**
 * Input processors for the Observer or Reflector agent. Only the built-in default provider
 * options are adjusted; provider options the user set are sent unchanged.
 */
export function geminiThinkingDefaultsProcessors(
  providerOptions: ProviderOptions,
  phase: 'observation' | 'reflection',
): InputProcessor[] {
  if (providerOptions !== OBSERVATIONAL_MEMORY_DEFAULTS[phase].providerOptions) return [];
  return [createGeminiThinkingDefaultsProcessor(phase)];
}
