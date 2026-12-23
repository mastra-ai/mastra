import type { BuilderSettingsResponse } from '@mastra/client-js';
import { useLLMProviders } from '@mastra/react/hooks/llm';
import { GATEWAY_PROVIDER_ID } from '../model-setup';
import { useAllModels } from './use-filtered-models';
import type { ModelInfo } from './use-filtered-models';
import { useBuilderFilteredModels, useBuilderModelPolicy } from '@/domains/agent-builder';
import { useBuilderSettings } from '@/domains/agent-builder/hooks/use-builder-settings';

type BuilderModelPolicy = Pick<NonNullable<BuilderSettingsResponse['modelPolicy']>, 'active' | 'default'>;

export type DefaultModel = { provider: string; modelId: string };

/**
 * Gateway models a new scorer or analysis starts on, cheapest capable first. The Gateway's catalog changes with its
 * key, so the first one it lists wins.
 */
export const GATEWAY_DEFAULT_MODEL_IDS = ['openai/gpt-5-mini', 'openai/gpt-6-luna'];

/**
 * The model to preselect when nothing is chosen yet: the admin's default, else a Mastra Gateway model, so it runs on
 * the Gateway without provider keys. `models` is what the picker offers (already filtered by the admin policy).
 */
export function pickDefaultModel(models: ModelInfo[], policy: BuilderModelPolicy): DefaultModel | undefined {
  if (policy.active && policy.default) return { provider: policy.default.provider, modelId: policy.default.modelId };
  for (const modelId of GATEWAY_DEFAULT_MODEL_IDS) {
    if (models.some(model => model.provider === GATEWAY_PROVIDER_ID && model.model === modelId)) {
      return { provider: GATEWAY_PROVIDER_ID, modelId };
    }
  }
  return undefined;
}

/** `pickDefaultModel` on this Studio's providers and admin policy; `undefined` until both have loaded. */
export function useDefaultModel(): DefaultModel | undefined {
  const { data, isLoading: providersLoading } = useLLMProviders();
  const { isLoading: settingsLoading } = useBuilderSettings();
  const policy = useBuilderModelPolicy();
  const models = useBuilderFilteredModels(useAllModels(data?.providers ?? []), policy);
  if (providersLoading || settingsLoading) return undefined;
  return pickDefaultModel(models, policy);
}
