import type { JSONValue } from '../../stream/types';
import { ANTHROPIC_THINKING_BUDGET_TOKENS, getAnthropicThinkingCapability } from './anthropic-thinking';
import { resolveGoogleThinkingConfig } from './gemini-thinking';
import { normalizeAnthropicModelId, stripMastraGatewayPrefix } from './model-ids';
import { runThinkingLevel } from './thinking';
import type { ThinkingLevelSetting } from './thinking';
import { thinkingRequestFormatFor } from './thinking-request';

export type ThinkingProviderOptionsRecord = Record<string, Record<string, JSONValue>>;

/**
 * Per-call `providerOptions` that ask `modelId` to think at `level`, for callers that pass
 * options with a request instead of wrapping the model. Undefined when the level is off or the
 * model has no known thinking control.
 */
export function thinkingProviderOptions(
  modelId: string,
  level: ThinkingLevelSetting | undefined,
): ThinkingProviderOptionsRecord | undefined {
  if (!level || level === 'off') return undefined;
  const format = thinkingRequestFormatFor(modelId);
  // No catalog entry is available here, so limit the level to what the provider accepts.
  const acceptedEfforts = format?.acceptedEfforts;
  const runLevel = runThinkingLevel(
    modelId,
    level,
    acceptedEfforts && [{ type: 'effort', values: [...acceptedEfforts] }],
  );
  if (runLevel === 'off') return undefined;
  const [provider = '', ...rest] = stripMastraGatewayPrefix(modelId).split('/');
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
