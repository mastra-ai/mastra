import type { JSONValue } from '../../stream/types';
import { ANTHROPIC_THINKING_BUDGET_TOKENS, getAnthropicThinkingCapability } from './anthropic-thinking';
import { resolveGoogleThinkingConfig } from './gemini-thinking';
import { MASTRA_GATEWAY_PREFIX, normalizeAnthropicModelId, stripMastraGatewayPrefix } from './model-ids';
import { openRouterReasoning } from './openrouter-reasoning';
import type { ModelReasoningOption } from '../model/gateways/base';
import { requestableReasoningOptions, runThinkingLevel } from './thinking';
import type { ActiveThinkingLevel, ThinkingLevelSetting } from './thinking';
import { isThinkingAdapterProvider, thinkingRequestFormatFor } from './thinking-request';

export type ThinkingProviderOptionsRecord = Record<string, Record<string, JSONValue>>;

/** The options the native Anthropic, OpenAI or Google provider reads, or undefined when the model cannot think. */
function nativeThinkingOptions(
  provider: string,
  bareModelId: string,
  runLevel: ActiveThinkingLevel,
): ThinkingProviderOptionsRecord | undefined {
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
  const thinkingConfig = resolveGoogleThinkingConfig(bareModelId, runLevel);
  return thinkingConfig ? { google: { thinkingConfig } } : undefined;
}

/**
 * Per-call `providerOptions` that ask `modelId` to think at `level`, for callers that pass
 * options with a request instead of wrapping the model. Undefined when the level is off or the
 * model has no known thinking control.
 *
 * `reasoningOptions` is the model's catalog entry (`getModelReasoningOptions` on the server). A model
 * it lists without reasoning is not asked at all, since the gateway refuses `reasoning` for it. A
 * Gateway-routed OpenAI, Anthropic or Google model is asked through the gateway only when the entry
 * says it can reason.
 */
export function thinkingProviderOptions(
  modelId: string,
  level: ThinkingLevelSetting | undefined,
  reasoningOptions?: readonly ModelReasoningOption[],
): ThinkingProviderOptionsRecord | undefined {
  if (!level || level === 'off') return undefined;
  const runLevel = runThinkingLevel(modelId, level, reasoningOptions);
  if (runLevel === 'off') return undefined;
  const [provider = '', ...rest] = stripMastraGatewayPrefix(modelId).split('/');

  if (isThinkingAdapterProvider(provider)) {
    const native = nativeThinkingOptions(provider, rest.join('/'), runLevel);
    if (!native || !modelId.startsWith(MASTRA_GATEWAY_PREFIX)) return native;
    if (!requestableReasoningOptions(modelId, reasoningOptions)?.length) return native;
    // The gateway's chat endpoint reads only OpenRouter's `reasoning` and translates it for each
    // provider. Its Anthropic client, used with a custom fetch, still reads the native key.
    return { ...native, openrouter: openRouterReasoning(runLevel) };
  }

  const format = thinkingRequestFormatFor(modelId);
  const options = format?.sendEffort?.(runLevel) ?? format?.enableThinking;
  return format && options ? { [format.optionsKey]: options } : undefined;
}
