import { MASTRA_GATEWAY_PREFIX } from '../reasoning/model-ids';
import type { ThinkingLevelSetting } from '../reasoning/thinking';
import { thinkingProviderOptions } from '../reasoning/thinking-provider-options';
import { getModelReasoningOptions } from './provider-registry';
import type { SharedProviderOptions } from './shared.types';

/** The router id of a resolved model. AI SDK models name their API after the provider, as in `openai.responses`. */
function routerIdOf(model: { provider: string; modelId: string; gatewayId?: string }): string {
  const [provider] = model.provider.split('.');
  return `${model.gatewayId === 'mastra' ? MASTRA_GATEWAY_PREFIX : ''}${provider}/${model.modelId}`;
}

/**
 * `providerOptions` plus the ones that ask `model` to think at `level`. The level's options replace the same ones and
 * the rest stay. Without a level that asks this model to think, `providerOptions` is returned as it is.
 */
export function withThinkingLevel(
  model: { provider: string; modelId: string; gatewayId?: string },
  level: ThinkingLevelSetting | undefined,
  providerOptions?: SharedProviderOptions,
): SharedProviderOptions | undefined {
  if (!level || level === 'off') return providerOptions;
  const modelId = routerIdOf(model);
  const levelOptions = thinkingProviderOptions(modelId, level, getModelReasoningOptions(modelId));
  if (!levelOptions) return providerOptions;
  const merged: SharedProviderOptions = { ...providerOptions };
  for (const [provider, options] of Object.entries(levelOptions)) {
    merged[provider] = { ...providerOptions?.[provider], ...options };
  }
  return merged;
}
