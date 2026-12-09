import type { ProviderMetadata } from '../../../../stream/types';

/**
 * The part of a step's provider metadata that says what the call cost. The rest, such as search
 * grounding, can be large, and the loop state that carries this is saved with the run.
 */
export function reportedCost(metadata: ProviderMetadata | undefined): ProviderMetadata | undefined {
  const cost = metadata?.gateway?.cost;
  const usage = metadata?.openrouter?.usage;
  // Service tiers change the price: Anthropic reports fast mode in the raw usage, OpenAI reports the tier.
  const anthropicUsage = metadata?.anthropic?.usage;
  const speed =
    anthropicUsage && typeof anthropicUsage === 'object' && !Array.isArray(anthropicUsage)
      ? anthropicUsage.speed
      : undefined;
  const serviceTier = metadata?.openai?.serviceTier;
  if (cost === undefined && usage === undefined && speed === undefined && serviceTier === undefined) return undefined;
  return {
    ...(cost === undefined ? {} : { gateway: { cost } }),
    ...(usage === undefined ? {} : { openrouter: { usage } }),
    ...(speed === undefined ? {} : { anthropic: { usage: { speed } } }),
    ...(serviceTier === undefined ? {} : { openai: { serviceTier } }),
  };
}
