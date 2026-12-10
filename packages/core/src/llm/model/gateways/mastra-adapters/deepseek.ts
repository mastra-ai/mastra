import { createDeepSeek } from '@ai-sdk/deepseek-v7';
import type { LanguageModelV4CallOptions } from '@ai-sdk/provider-v7';
import type { GatewayObject } from '../mastra-native-media.js';
import type { NativeGatewayAdapter } from '../mastra-native-model.js';

export const deepseekGatewayAdapter: NativeGatewayAdapter = {
  api: 'chat',
  create: (config, modelId) => createDeepSeek(config)(modelId),
};

/** Direct DeepSeek gates strict schemas on its /beta URL; the gateway qualifies its own routes. */
export function prepareDeepSeekGatewayCall(options: LanguageModelV4CallOptions): LanguageModelV4CallOptions {
  return {
    ...options,
    tools: options.tools?.map(tool => (tool.type === 'function' ? { ...tool, strict: undefined } : tool)),
    responseFormat: options.responseFormat?.type === 'json' ? { type: 'json' } : options.responseFormat,
  };
}

export function deepseekGatewayRequest(body: GatewayObject, options: LanguageModelV4CallOptions): GatewayObject {
  const result = { ...body };
  if (body.thinking && typeof body.thinking === 'object') {
    result.reasoning = { enabled: (body.thinking as GatewayObject).type !== 'disabled' };
    delete result.thinking;
  }
  if (body.user_id !== undefined) {
    result.user = body.user_id;
    delete result.user_id;
  }
  const format = options.responseFormat;
  if (format?.type === 'json' && format.schema)
    result.response_format = {
      type: 'json_schema',
      json_schema: {
        name: format.name ?? 'response',
        description: format.description,
        schema: format.schema,
        strict: true,
      },
    };
  return result;
}
