/**
 * Provider-specific options for AI SDK models
 *
 * This file imports and re-exports provider options from AI SDK v5 packages
 * to provide type-safe provider options based on the selected provider.
 */

// Import types from AI SDK packages
import type { AnthropicProviderOptions } from '@ai-sdk/anthropic-v6';
import type { DeepSeekLanguageModelChatOptions } from '@ai-sdk/deepseek-v7';
import type { GoogleGenerativeAIProviderOptions } from '@ai-sdk/google-v7';
import type { OpenAIResponsesProviderOptions as OpenAIResponsesProviderOptionsV6 } from '@ai-sdk/openai-v6';
import type { OpenAIResponsesProviderOptions } from '@ai-sdk/openai-v7';
import type { SharedV2ProviderOptions } from '@ai-sdk/provider-v5';
import type { SharedV3ProviderOptions } from '@ai-sdk/provider-v6';
import type { SharedV4ProviderOptions } from '@ai-sdk/provider-v7';
import type { XaiLanguageModelResponsesOptions as XaiProviderOptions } from '@ai-sdk/xai-v7';

// Re-export the types
export type {
  AnthropicProviderOptions,
  GoogleGenerativeAIProviderOptions,
  OpenAIResponsesProviderOptions,
  XaiProviderOptions,
};

// The provider still accepts these legacy reasoning values and normalizes them with warnings.
export type DeepSeekChatOptions = Omit<DeepSeekLanguageModelChatOptions, 'thinking' | 'reasoningEffort'> & {
  thinking?: { type?: NonNullable<DeepSeekLanguageModelChatOptions['thinking']>['type'] | 'adaptive' };
  reasoningEffort?: DeepSeekLanguageModelChatOptions['reasoningEffort'] | 'medium' | 'xhigh';
};

// Types come from v7 because v6's declarations fail strict consumers without skipLibCheck (TS2411), but the
// built-in Google provider runs on v6, which rejects 'AUDIO' response modalities.
export type GoogleProviderOptions = Omit<GoogleGenerativeAIProviderOptions, 'responseModalities'> & {
  responseModalities?: ('TEXT' | 'IMAGE')[];
};
export type OpenAITransport = 'auto' | 'websocket' | 'fetch';
export type ResponsesWebSocketOptions = {
  /**
   * WebSocket endpoint URL.
   * @default 'wss://api.openai.com/v1/responses'
   */
  url?: string;
  /**
   * Additional headers sent when establishing the WebSocket connection.
   * Authorization and OpenAI-Beta are managed internally.
   */
  headers?: Record<string, string>;
  /**
   * Whether to close the WebSocket connection when the stream finishes.
   * @default true
   */
  closeOnFinish?: boolean;
};
export type OpenAIWebSocketOptions = ResponsesWebSocketOptions;
export type OpenAIProviderOptions = OpenAIResponsesProviderOptions & {
  /**
   * Select the transport used for streaming responses.
   * - `fetch` uses HTTP streaming.
   * - `websocket` uses the OpenAI Responses WebSocket API when supported.
   * - `auto` chooses WebSocket when supported, otherwise falls back to fetch.
   */
  transport?: OpenAITransport;
  /**
   * WebSocket-specific configuration for OpenAI streaming.
   */
  websocket?: OpenAIWebSocketOptions;
};
export type AzureWebSocketOptions = Omit<ResponsesWebSocketOptions, 'url'> & {
  /**
   * WebSocket endpoint URL.
   * @default resource-specific Azure OpenAI Responses URL
   */
  url?: string;
};
export type AzureProviderOptions = OpenAIResponsesProviderOptionsV6 & {
  /**
   * Select the transport used for streaming responses.
   * - `fetch` uses HTTP streaming.
   * - `websocket` uses the Azure OpenAI Responses WebSocket API when supported.
   * - `auto` chooses WebSocket when supported, otherwise falls back to fetch.
   */
  transport?: OpenAITransport;
  /**
   * WebSocket-specific configuration for Azure OpenAI Responses streaming.
   */
  websocket?: AzureWebSocketOptions;
};
export type DeepSeekProviderOptions = DeepSeekChatOptions;

/**
 * Provider options for AI SDK models.
 *
 * Provider options are keyed by provider ID and contain provider-specific configuration.
 * This type extends SharedV2ProviderOptions to maintain compatibility with AI SDK.
 *
 * Each provider's options can include both known typed options and unknown keys for
 * forward compatibility with new provider features.
 *
 * @example
 * ```ts
 * const result = await agent.generate('hello', {
 *   providerOptions: {
 *     anthropic: {
 *       sendReasoning: true,
 *       thinking: { type: 'enabled', budget: ['low'] }
 *     }
 *   }
 * });
 * ```
 */
export type ProviderOptions = (SharedV2ProviderOptions | SharedV3ProviderOptions | SharedV4ProviderOptions) & {
  anthropic?: AnthropicProviderOptions & Record<string, any>;
  deepseek?: DeepSeekProviderOptions & Record<string, any>;
  google?: GoogleProviderOptions & Record<string, any>;
  openai?: OpenAIProviderOptions & Record<string, any>;
  azure?: AzureProviderOptions & Record<string, any>;
  xai?: XaiProviderOptions & Record<string, any>;
};

/**
 * Recursively deep-merges provider-options. When both sides have plain objects
 * at the same key, their keys are merged. Arrays and class instances (Date,
 * Map, etc.) are replaced wholesale. Within colliding leaf keys, `override`
 * wins.
 */
export function mergeProviderOptions<
  T extends ProviderOptions | SharedV2ProviderOptions | SharedV3ProviderOptions | SharedV4ProviderOptions,
>(base: T | undefined, override: T | undefined): T | undefined {
  if (!base) return override;
  if (!override) return base;
  return deepMerge(base, override) as T;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function deepMerge(base: unknown, override: unknown): unknown {
  if (override === undefined) return base;
  if (base === undefined) return override;
  if (isPlainObject(base) && isPlainObject(override)) {
    const out: Record<string, unknown> = { ...base };
    for (const key of Object.keys(override)) {
      out[key] = deepMerge(base[key], override[key]);
    }
    return out;
  }
  return override;
}
