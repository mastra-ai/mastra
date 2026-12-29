import { getModelReasoningOptions } from '../../llm/model/provider-registry';
import type { ModelRouterLanguageModel } from '../../llm/model/router';
import type { MastraModelConfig } from '../../llm/model/shared.types';
import { leastThinkingProviderOptions } from '../../llm/reasoning/thinking-provider-options';

/** Low-cost model `'auto'` picks, per provider of the run's model. */
const AUTO_MODELS = new Map([
  ['anthropic', 'anthropic/claude-haiku-5-5'],
  ['openai', 'openai/gpt-6-luna'],
  ['google', 'google/gemini-3.5-flash-lite'],
  ['deepseek', 'deepseek/deepseek-flash'],
]);

/** The ID to look a resolved model up by in provider data, such as `openai/gpt-6-luna`. */
export function lookupIdOf(model: unknown): string | undefined {
  if (typeof model === 'string') return model;
  if (!model || typeof model !== 'object') return undefined;
  // Router configs, `{ id: 'openai/gpt-6-luna', apiKey }`, and models made from a router string.
  if ('id' in model && typeof model.id === 'string') return model.id;
  if ('providerId' in model && 'modelId' in model) {
    const { providerId, modelId } = model;
    if (typeof providerId === 'string' && typeof modelId === 'string') return `${providerId}/${modelId}`;
  }
  if ('provider' in model && 'modelId' in model) {
    const { provider, modelId } = model;
    if (typeof provider === 'string' && typeof modelId === 'string') {
      // AI SDK providers name themselves `openai.chat`, `anthropic.messages` and so on.
      return `${provider.split('.')[0]}/${modelId}`;
    }
  }
  return undefined;
}

export interface ResolvedPromptSuggestionModel {
  /** Model to call. */
  model: MastraModelConfig;
  /** ID used to look up the model's reasoning controls, when one is known. */
  lookupId?: string;
}

/** Checks the method, not the class: another copy of `@mastra/core` may have made the model. */
function isRoutedModel(model: MastraModelConfig): model is ModelRouterLanguageModel {
  return typeof model === 'object' && '_withModel' in model && typeof model._withModel === 'function';
}

/** Picks the model for `'auto'`: the low-cost one its provider has on the same route, or `runModel` itself. */
export function resolveAutoPromptSuggestionModel(runModel: MastraModelConfig): ResolvedPromptSuggestionModel {
  if (isRoutedModel(runModel)) {
    const pick = AUTO_MODELS.get(runModel.provider);
    const model = pick && runModel._withModel(pick);
    if (model) return { model, lookupId: pick };
  }
  return { model: runModel, lookupId: lookupIdOf(runModel) };
}

/** Provider options that keep the suggestion model's thinking as low as it goes. */
export function promptSuggestionProviderOptions(lookupId: string | undefined) {
  if (!lookupId) return undefined;
  return leastThinkingProviderOptions(lookupId, getModelReasoningOptions(lookupId));
}
