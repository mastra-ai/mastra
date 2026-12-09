import type { GoogleGenerativeAIProviderOptions } from '@ai-sdk/google-v7';
import { describe, expectTypeOf, it } from 'vitest';
import type {
  DeepSeekChatOptions,
  DeepSeekProviderOptions,
  GoogleProviderOptions,
  ProviderOptions,
} from './provider-options';

describe('ProviderOptions type tests', () => {
  it('accepts current and runtime-supported legacy DeepSeek options', () => {
    const current: DeepSeekProviderOptions = {
      thinking: { type: 'enabled' },
      reasoningEffort: 'max',
      userId: 'user-1',
      logprobs: true,
      topLogprobs: 5,
    };
    const legacy: DeepSeekChatOptions = { thinking: { type: 'adaptive' }, reasoningEffort: 'xhigh' };
    const options: ProviderOptions = { deepseek: { ...current, ...legacy, reasoningEffort: 'medium' } };

    expectTypeOf(current).toExtend<DeepSeekChatOptions>();
    expectTypeOf(options).toExtend<ProviderOptions>();
    expectTypeOf<DeepSeekProviderOptions['reasoningEffort']>().toEqualTypeOf<
      'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined
    >();
  });

  it('accepts Azure Responses WebSocket options with Responses continuation options', () => {
    const options: ProviderOptions = {
      azure: {
        transport: 'websocket',
        websocket: {
          url: 'wss://example-resource.openai.azure.com/openai/v1/responses',
          headers: { 'x-ms-client-request-id': 'request-1' },
          closeOnFinish: false,
        },
        store: false,
        previousResponseId: 'resp_123',
      },
    };

    expectTypeOf(options.azure?.transport).toEqualTypeOf<'auto' | 'websocket' | 'fetch' | undefined>();
    expectTypeOf(options.azure?.websocket?.closeOnFinish).toEqualTypeOf<boolean | undefined>();
    expectTypeOf(options.azure?.previousResponseId).toEqualTypeOf<string | null | undefined>();
  });

  // @ai-sdk/google v3 declarations fail strict consumers without skipLibCheck (TS2411 on usageMetadata), and core
  // ships the declarations its public types reference. The v4 declarations don't have that problem.
  it('uses @ai-sdk/google v4 types for Google options', () => {
    expectTypeOf<GoogleProviderOptions>().toEqualTypeOf<GoogleGenerativeAIProviderOptions>();
  });
});
