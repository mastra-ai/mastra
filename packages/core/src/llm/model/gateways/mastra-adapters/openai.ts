import { createOpenAI } from '@ai-sdk/openai-v7';
import type { NativeGatewayAdapter } from '../mastra-native-model.js';

export const openaiGatewayAdapter: NativeGatewayAdapter = {
  api: 'responses',
  create: (config, modelId, api) =>
    api === 'chat' ? createOpenAI(config).chat(modelId) : createOpenAI(config).responses(modelId),
};
