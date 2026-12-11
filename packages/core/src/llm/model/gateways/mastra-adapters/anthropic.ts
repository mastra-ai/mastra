import { createAnthropic } from '@ai-sdk/anthropic-v7';
import type { LanguageModelV4CallOptions } from '@ai-sdk/provider-v7';
import type { NativeGatewayAdapter } from '../mastra-native-model.js';

export const anthropicGatewayAdapter: NativeGatewayAdapter = {
  api: 'messages',
  create: (config, modelId) => createAnthropic(config)(modelId),
};

export function preserveCallerAnthropicBetas(
  requestHeaders: Headers,
  configuredHeaders: Record<string, string>,
  options?: LanguageModelV4CallOptions,
): void {
  // PDF support is GA. Older SDKs add this retired beta automatically; retain it only
  // when the caller explicitly requested it, so gateway beta qualification stays authoritative.
  const beta = 'pdfs-2024-09-25';
  const requested = [
    new Headers(configuredHeaders).get('anthropic-beta'),
    Object.entries(options?.headers ?? {}).find(([key]) => key.toLowerCase() === 'anthropic-beta')?.[1],
    ...((options?.providerOptions?.anthropic?.anthropicBeta as string[] | undefined) ?? []),
  ];
  if (
    !requested.some(value =>
      value
        ?.split(',')
        .map(item => item.trim())
        .includes(beta),
    )
  ) {
    const remaining = requestHeaders
      .get('anthropic-beta')
      ?.split(',')
      .filter(item => item.trim() !== beta)
      .join(',');
    if (remaining) requestHeaders.set('anthropic-beta', remaining);
    else requestHeaders.delete('anthropic-beta');
  }
}
