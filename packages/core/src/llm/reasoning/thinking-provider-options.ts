import type { JSONValue } from '../../stream/types';
import type { ModelReasoningOption } from '../model/gateways/base';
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

const LEAST_OPENAI_EFFORTS = ['none', 'minimal', 'low'] as const;
const LEAST_GOOGLE_LEVELS = ['minimal', 'low'] as const;

/**
 * Per-call `providerOptions` that ask `modelId` to think as little as it can, for quick side calls
 * (such as a predicted next prompt) that need an answer rather than a deliberation. Picks the lowest
 * control the model lists in `reasoningOptions` (from `getModelReasoningOptions`). Undefined when the
 * model has no known control, or only thinks when asked to, as Anthropic models do.
 */
export function leastThinkingProviderOptions(
  modelId: string,
  reasoningOptions: readonly ModelReasoningOption[] | undefined,
): ThinkingProviderOptionsRecord | undefined {
  if (!reasoningOptions?.length) return undefined;
  const [provider = ''] = stripMastraGatewayPrefix(modelId).split('/');
  const efforts = reasoningOptions.flatMap(option => (option.type === 'effort' ? option.values : []));

  if (provider === 'openai') {
    const reasoningEffort = LEAST_OPENAI_EFFORTS.find(effort => efforts.includes(effort));
    return reasoningEffort ? { openai: { reasoningEffort } } : undefined;
  }
  if (provider === 'google') {
    const thinkingLevel = LEAST_GOOGLE_LEVELS.find(level => efforts.includes(level));
    if (thinkingLevel) return { google: { thinkingConfig: { thinkingLevel } } };
    const budget = reasoningOptions.find(option => option.type === 'budget_tokens');
    if (!budget) return undefined;
    const canTurnOff = reasoningOptions.some(option => option.type === 'toggle');
    return { google: { thinkingConfig: { thinkingBudget: canTurnOff ? 0 : (budget.min ?? 0) } } };
  }
  return undefined;
}
