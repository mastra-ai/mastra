import type { JSONValue } from '../../stream/types';
import { MASTRA_GATEWAY_PREFIX, stripMastraGatewayPrefix } from './model-ids';
import type { ActiveThinkingLevel } from './thinking';

type ThinkingProviderOptions = Record<string, JSONValue>;

export interface ThinkingRequestFormat {
  optionsKey: string;
  sendEffort?: (effort: ActiveThinkingLevel) => ThinkingProviderOptions;
  acceptedEfforts?: readonly ActiveThinkingLevel[];
  enableThinking?: ThinkingProviderOptions;
  /** The provider turns an effort into a token budget for models that only publish `budget_tokens`. */
  convertsEffortToBudget?: boolean;
}

const LOW_TO_HIGH: readonly ActiveThinkingLevel[] = ['low', 'medium', 'high'];
const sendReasoningEffort = (reasoningEffort: ActiveThinkingLevel): ThinkingProviderOptions => ({ reasoningEffort });
const ENABLE_REASONING: ThinkingProviderOptions = { reasoning: { enabled: true } };

const OPENROUTER_FORMAT: ThinkingRequestFormat = {
  optionsKey: 'openrouter',
  sendEffort: effort => ({ reasoning: { effort } }),
  enableThinking: ENABLE_REASONING,
};

const REQUEST_FORMATS_BY_PROVIDER: Partial<Record<string, ThinkingRequestFormat>> = {
  deepseek: {
    optionsKey: 'deepseek',
    sendEffort: sendReasoningEffort,
    enableThinking: { thinking: { type: 'enabled' } },
  },
  openrouter: OPENROUTER_FORMAT,
  alibaba: { optionsKey: 'alibaba', enableThinking: { enableThinking: true } },
  groq: { optionsKey: 'groq', sendEffort: sendReasoningEffort, acceptedEfforts: LOW_TO_HIGH },
  mistral: { optionsKey: 'mistral', sendEffort: sendReasoningEffort, acceptedEfforts: ['high'] },
  xai: { optionsKey: 'xai', sendEffort: sendReasoningEffort, acceptedEfforts: [...LOW_TO_HIGH, 'xhigh'] },
  togetherai: {
    optionsKey: 'togetherai',
    sendEffort: sendReasoningEffort,
    acceptedEfforts: LOW_TO_HIGH,
    enableThinking: ENABLE_REASONING,
  },
  deepinfra: {
    optionsKey: 'deepinfra',
    sendEffort: sendReasoningEffort,
    acceptedEfforts: LOW_TO_HIGH,
    enableThinking: ENABLE_REASONING,
  },
  cerebras: { optionsKey: 'cerebras', sendEffort: sendReasoningEffort },
  perplexity: { optionsKey: 'perplexity', sendEffort: effort => ({ reasoning_effort: effort }) },
};

// Cortex reads `reasoning_effort` for GPT, the `reasoning` object for Claude, and ignores both for other models.
function cortexFormatFor(bareModelId: string): ThinkingRequestFormat | undefined {
  const cortex = { optionsKey: 'snowflakeCortex', acceptedEfforts: LOW_TO_HIGH };
  if (bareModelId.startsWith('openai-')) return { ...cortex, sendEffort: sendReasoningEffort };
  if (bareModelId.startsWith('claude-')) {
    return { ...cortex, sendEffort: effort => ({ reasoning: { effort } }), convertsEffortToBudget: true };
  }
  return undefined;
}

const THINKING_ADAPTER_PROVIDERS: ReadonlySet<string> = new Set(['anthropic', 'openai', 'google']);

export function isThinkingAdapterProvider(provider: string): boolean {
  return THINKING_ADAPTER_PROVIDERS.has(provider);
}

const PROVIDERS_ROUTED_WITHOUT_THINKING: ReadonlySet<string> = new Set([
  'github-copilot',
  'kimi-for-coding',
  'moonshotai',
  'amazon-bedrock',
]);

export function isRoutedWithoutThinking(modelId: string): boolean {
  const [provider = ''] = stripMastraGatewayPrefix(modelId).split('/');
  return PROVIDERS_ROUTED_WITHOUT_THINKING.has(provider);
}

export function thinkingRequestFormatFor(modelId: string): ThinkingRequestFormat | undefined {
  const routedThroughMastraGateway = modelId.startsWith(MASTRA_GATEWAY_PREFIX);
  const [provider = '', bareModelId = ''] = stripMastraGatewayPrefix(modelId).split('/');
  if (isThinkingAdapterProvider(provider)) return undefined;
  if (routedThroughMastraGateway) return OPENROUTER_FORMAT;
  if (provider === 'snowflake-cortex') return cortexFormatFor(bareModelId);
  return REQUEST_FORMATS_BY_PROVIDER[provider.includes('alibaba') ? 'alibaba' : provider];
}
