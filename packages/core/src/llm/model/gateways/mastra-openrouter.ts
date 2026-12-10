import type { LanguageModelV3 } from '@ai-sdk/provider-v6';
import { createOpenRouter } from '@openrouter/ai-sdk-provider-v6';
import { markMastraGatewayChatModel, prepareToolsForMastraGateway } from '../mastra-gateway-provider-tools.js';
import type { GatewaySdkConfig } from './mastra-model.js';

/** Existing Gateway Chat behavior, shared by direct resolution and adapter selection. */
export function createGatewayOpenRouterModel(config: GatewaySdkConfig, modelId: string): LanguageModelV3 {
  const model = createOpenRouter(config).chat(modelId);
  const doGenerate = model.doGenerate.bind(model);
  const doStream = model.doStream.bind(model);
  model.doGenerate = async options => doGenerate(prepareToolsForMastraGateway(options, `mastra/${modelId}`));
  model.doStream = async options => doStream(prepareToolsForMastraGateway(options, `mastra/${modelId}`));
  return markMastraGatewayChatModel(model);
}
