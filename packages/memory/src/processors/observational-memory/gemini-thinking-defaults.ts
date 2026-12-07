import type { RequestContext } from '@mastra/core/request-context';

import { OBSERVATIONAL_MEMORY_DEFAULTS } from './constants';
import type { ProviderOptions } from './types';

/**
 * Thinking budgets the built-in defaults send to Gemini 2.x models, which take a token
 * budget and reject `thinkingLevel`. Gemini 3 and later get the `thinkingLevel` from
 * `OBSERVATIONAL_MEMORY_DEFAULTS`, since Google deprecated `thinkingBudget` for them.
 */
const GEMINI_2_THINKING_BUDGETS = { observation: 215, reflection: 1024 } as const;

function getModelId(model: unknown, requestContext?: RequestContext): string | undefined {
  if (typeof model === 'string') return model;
  if (typeof model === 'function') {
    if (!requestContext) return undefined;
    try {
      const resolved = model({ requestContext });
      if (resolved instanceof Promise) {
        resolved.catch(() => undefined);
        return undefined;
      }
      return getModelId(resolved);
    } catch {
      return undefined;
    }
  }
  if (model && typeof model === 'object' && typeof (model as { modelId?: unknown }).modelId === 'string') {
    return (model as { modelId: string }).modelId;
  }
  return undefined;
}

/**
 * Swap the default Gemini thinking level for the matching token budget when the model is
 * a Gemini 2.x model. Provider options the user set are returned unchanged.
 */
export function resolveDefaultGeminiThinking(
  providerOptions: ProviderOptions,
  phase: 'observation' | 'reflection',
  model: unknown,
  requestContext?: RequestContext,
): ProviderOptions {
  if (providerOptions !== OBSERVATIONAL_MEMORY_DEFAULTS[phase].providerOptions) return providerOptions;
  const modelName = getModelId(model, requestContext)?.split('/').pop()?.toLowerCase();
  if (!modelName?.startsWith('gemini-2')) return providerOptions;
  return {
    ...providerOptions,
    google: { ...providerOptions.google, thinkingConfig: { thinkingBudget: GEMINI_2_THINKING_BUDGETS[phase] } },
  };
}
