import { createGoogleGenerativeAI } from '@ai-sdk/google-v7';
import type { NativeGatewayAdapter } from '../mastra-native-model.js';

export const googleGatewayAdapter: NativeGatewayAdapter = {
  api: 'generateContent',
  create: (config, modelId) =>
    createGoogleGenerativeAI({ ...config, baseURL: config.baseURL.replace(/\/v1$/, '/v1beta') })(modelId),
};
