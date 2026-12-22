import { PROVIDER_REGISTRY } from '../provider-registry.js';
import type { ProviderConfig } from './base.js';

/**
 * What models.dev knows about the models a gateway offers. A gateway decides which models a key can call, but its own
 * list says nothing more about them: without release dates pickers can't tell a family's newest model from its oldest.
 * `describedBy` names the registry provider and model id that describe an offered model. A model the registry doesn't
 * know yet has no facts.
 */
export function registryFacts(
  models: string[],
  describedBy: (modelId: string) => { provider: string; modelId: string },
): Pick<ProviderConfig, 'modelReleaseDates' | 'deprecatedModels'> {
  const registry: Record<string, ProviderConfig | undefined> = PROVIDER_REGISTRY;
  const modelReleaseDates: Record<string, string> = {};
  const deprecatedModels: string[] = [];
  for (const id of models) {
    const { provider, modelId } = describedBy(id);
    const known = registry[provider];
    const dates = known?.modelReleaseDates ?? {};
    if (Object.hasOwn(dates, modelId)) modelReleaseDates[id] = dates[modelId]!;
    if (known?.deprecatedModels?.includes(modelId)) deprecatedModels.push(id);
  }
  return {
    modelReleaseDates: Object.keys(modelReleaseDates).length > 0 ? modelReleaseDates : undefined,
    deprecatedModels: deprecatedModels.length > 0 ? deprecatedModels : undefined,
  };
}
