import type { Provider } from '@mastra/client-js';
import { cleanProviderId } from '@mastra/playground-ui/domains/llm';
import type { ModelPickerProvider } from '@mastra/playground-ui/domains/llm';
import { useLLMProviders } from '@mastra/react/hooks/llm';
import { useOnMastraPlatform, withModelSetup } from '../model-setup';
import { findProviderById } from '../utils';
import { useAllModels } from './use-filtered-models';
import { useFilteredProviders } from './use-filtered-providers';
import { useBuilderFilteredModels, useBuilderFilteredProviders, useBuilderModelPolicy } from '@/domains/agent-builder';

/**
 * This Studio's providers for the shared `ModelPicker`, as every model picker in Studio lists them: the admin's model
 * policy applied, the Mastra Gateway first and recommended, and each provider that can't run carrying its notice.
 */
export function useModelPickerProviders() {
  const { data, isLoading } = useLLMProviders();
  const policy = useBuilderModelPolicy();
  const registry: Provider[] = data?.providers ?? [];
  const sorted = useFilteredProviders(useBuilderFilteredProviders(registry, policy), '', false);
  const allowedModels = useBuilderFilteredModels(useAllModels(registry), policy);
  const { onPlatform } = useOnMastraPlatform();
  const listed: ModelPickerProvider[] = sorted.map(provider => ({
    id: provider.id,
    name: provider.name,
    connected: provider.connected,
    models: allowedModels
      .filter(model => model.provider === provider.id)
      .map(model => ({ id: model.model, releaseDate: model.releaseDate })),
  }));

  return {
    providers: withModelSetup(listed, registry, onPlatform),
    registry,
    isLoading,
    /** The registry's id for a saved provider: `custom` is `acme/custom` when a gateway serves it. */
    resolveProviderId: (providerId: string) => {
      const cleaned = cleanProviderId(providerId);
      return findProviderById(registry, cleaned)?.id || cleaned;
    },
  };
}
