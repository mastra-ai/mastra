import { getModelReasoningOptions } from '../../llm/model/provider-registry';
import type { MastraModelConfig } from '../../llm/model/shared.types';
import { leastThinkingProviderOptions } from '../../llm/reasoning/thinking-provider-options';

/** Low-cost model `'auto'` picks, per provider of the agent's model. */
export const PROMPT_SUGGESTION_AUTO_MODELS: Readonly<Record<string, string>> = {
  anthropic: 'anthropic/claude-haiku-5-5',
  openai: 'openai/gpt-6-luna',
  google: 'google/gemini-3.5-flash-lite',
  deepseek: 'deepseek/deepseek-flash',
};

const GATEWAY_PREFIX = 'mastra/';

/**
 * The router ID of a resolved model, when that ID alone rebuilds it. A model made from a router
 * string keeps its ID; one built with its own client, URL or key has none, so `'auto'` can't swap it.
 */
export function routerIdOf(model: unknown): string | undefined {
  if (typeof model === 'string') return model;
  if (model && typeof model === 'object' && 'specificationVersion' in model && 'id' in model) {
    return typeof model.id === 'string' ? model.id : undefined;
  }
  return undefined;
}

/** The ID to look a resolved model up by in provider data, such as `openai/gpt-6-luna`. */
export function lookupIdOf(model: unknown): string | undefined {
  const routerId = routerIdOf(model);
  if (routerId) return routerId;
  if (!model || typeof model !== 'object') return undefined;
  // Router configs: `{ id: 'openai/gpt-6-luna', apiKey }` or `{ providerId, modelId }`.
  if (!('specificationVersion' in model)) {
    const config = model as { id?: unknown; providerId?: unknown; modelId?: unknown };
    if (typeof config.id === 'string') return config.id;
    if (typeof config.providerId === 'string' && typeof config.modelId === 'string') {
      return `${config.providerId}/${config.modelId}`;
    }
  }
  if ('provider' in model && 'modelId' in model) {
    const { provider, modelId } = model as { provider: unknown; modelId: unknown };
    if (typeof provider === 'string' && typeof modelId === 'string') {
      // AI SDK providers name themselves `openai.chat`, `anthropic.messages` and so on.
      return `${provider.split('.')[0]}/${modelId}`;
    }
  }
  return undefined;
}

/**
 * The low-cost sibling of a router ID, keeping a `mastra/` gateway prefix so the call travels the
 * same gateway, or `undefined` when none is known.
 */
export function autoPromptSuggestionModelId(mainModelId: string): string | undefined {
  const prefix = mainModelId.startsWith(GATEWAY_PREFIX) ? GATEWAY_PREFIX : '';
  const provider = mainModelId.slice(prefix.length).split('/', 1)[0] ?? '';
  const pick = PROMPT_SUGGESTION_AUTO_MODELS[provider];
  return pick ? `${prefix}${pick}` : undefined;
}

export interface ResolvedPromptSuggestionModel {
  /** Model to call, or `undefined` to call the agent's own model. */
  model?: MastraModelConfig;
  /** ID used to look up the model's reasoning controls, when one is known. */
  lookupId?: string;
}

/** Picks the model for `'auto'`, given the agent's resolved model. */
export function resolveAutoPromptSuggestionModel(agentModel: unknown): ResolvedPromptSuggestionModel {
  const mainId = routerIdOf(agentModel);
  const pick = mainId ? autoPromptSuggestionModelId(mainId) : undefined;
  if (pick && pick !== mainId) return { model: pick, lookupId: pick };
  return { lookupId: lookupIdOf(agentModel) };
}

/** Provider options that keep the suggestion model's thinking as low as it goes. */
export function promptSuggestionProviderOptions(lookupId: string | undefined) {
  if (!lookupId) return undefined;
  return leastThinkingProviderOptions(lookupId, getModelReasoningOptions(lookupId));
}
