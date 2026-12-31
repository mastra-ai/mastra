import type { ProviderMetadata } from '../../../../stream/types';

/**
 * The part of a step's provider metadata that says what the call cost. The rest, such as search
 * grounding, can be large, and the loop state that carries this is saved with the run.
 */
export function reportedCost(metadata: ProviderMetadata | undefined): ProviderMetadata | undefined {
  const kept: ProviderMetadata = {};
  // A provider reports its charge as `cost` in its own metadata, as Vercel AI Gateway does.
  for (const [provider, value] of Object.entries(metadata ?? {})) {
    if (typeof value?.cost === 'number' || typeof value?.cost === 'string') kept[provider] = { cost: value.cost };
  }
  const usage = metadata?.openrouter?.usage;
  if (usage !== undefined) kept.openrouter = { ...kept.openrouter, usage };
  // Service tiers change the price: Anthropic reports fast mode in the raw usage, OpenAI reports the tier.
  const anthropicUsage = metadata?.anthropic?.usage;
  const speed =
    anthropicUsage && typeof anthropicUsage === 'object' && !Array.isArray(anthropicUsage)
      ? anthropicUsage.speed
      : undefined;
  if (speed !== undefined) kept.anthropic = { ...kept.anthropic, usage: { speed } };
  const serviceTier = metadata?.openai?.serviceTier;
  if (serviceTier !== undefined) kept.openai = { ...kept.openai, serviceTier };
  return Object.keys(kept).length > 0 ? kept : undefined;
}
