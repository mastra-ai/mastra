import type { JSONValue } from '../../stream/types';
import type { ModelReasoningOption } from '../model/gateways/base';
import { ANTHROPIC_THINKING_BUDGET_TOKENS, getAnthropicThinkingCapability } from './anthropic-thinking';
import { resolveGoogleThinkingConfig } from './gemini-thinking';
import { MASTRA_GATEWAY_PREFIX, normalizeAnthropicModelId, stripMastraGatewayPrefix } from './model-ids';
import { requestableReasoningOptions, runThinkingLevel } from './thinking';
import type { ThinkingLevelSetting } from './thinking';
import { thinkingRequestFormatFor } from './thinking-request';

export type ThinkingProviderOptionsRecord = Record<string, Record<string, JSONValue>>;

/**
 * Per-call `providerOptions` that ask `modelId` to think at `level`, for callers that pass
 * options with a request instead of wrapping the model. Undefined when the level is off or the
 * model has no known thinking control.
 *
 * `reasoningOptions` is the model's catalog entry (`getModelReasoningOptions` on the server). A model
 * routed through the Mastra gateway is asked only when its entry says it can reason: the gateway
 * refuses `reasoning` for a model that cannot.
 */
export function thinkingProviderOptions(
  modelId: string,
  level: ThinkingLevelSetting | undefined,
  reasoningOptions?: readonly ModelReasoningOption[],
): ThinkingProviderOptionsRecord | undefined {
  if (!level || level === 'off') return undefined;
  const viaGateway = modelId.startsWith(MASTRA_GATEWAY_PREFIX);
  if (viaGateway && !requestableReasoningOptions(modelId, reasoningOptions)?.length) return undefined;
  // The gateway's chat endpoint reads only OpenRouter's `reasoning`, whichever provider serves the model.
  const requestModelId = viaGateway ? `openrouter/${stripMastraGatewayPrefix(modelId)}` : modelId;
  const format = thinkingRequestFormatFor(requestModelId);
  // Without a catalog entry, limit the level to what the provider accepts.
  const acceptedEfforts = format?.acceptedEfforts;
  const runLevel = runThinkingLevel(
    modelId,
    level,
    reasoningOptions ?? (acceptedEfforts && [{ type: 'effort', values: [...acceptedEfforts] }]),
  );
  if (runLevel === 'off') return undefined;
  const [provider = '', ...rest] = requestModelId.split('/');
  const bareModelId = rest.join('/');

  if (provider === 'anthropic') {
    const capability = getAnthropicThinkingCapability(normalizeAnthropicModelId(bareModelId));
    if (capability === 'none') return undefined;
    return {
      anthropic:
        capability === 'adaptive'
          ? { thinking: { type: 'adaptive', display: 'summarized' }, effort: runLevel }
          : { thinking: { type: 'enabled', budgetTokens: ANTHROPIC_THINKING_BUDGET_TOKENS[runLevel] } },
    };
  }
  if (provider === 'openai') return { openai: { reasoningEffort: runLevel } };
  if (provider === 'google') {
    const thinkingConfig = resolveGoogleThinkingConfig(bareModelId, runLevel);
    return thinkingConfig ? { google: { thinkingConfig } } : undefined;
  }

  const options = format?.sendEffort?.(runLevel) ?? format?.enableThinking;
  return format && options ? { [format.optionsKey]: options } : undefined;
}
