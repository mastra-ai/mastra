import type { LanguageModelV4 } from '@ai-sdk/provider-v7';
import { createGatewayAdapterModel, gatewayAdapterSelection, gatewaySdkRegistered } from './mastra-model.js';
import type { GatewaySdkAdapter, GatewaySelection, GatewaySdkConfig } from './mastra-model.js';

export type { GatewayApi, GatewaySdk, GatewaySelection, GatewaySdkConfig } from './mastra-model.js';
export type GatewaySdkModel = LanguageModelV4;
export type GatewayCallOptions = Parameters<LanguageModelV4['doGenerate']>[0];
export type NativeGatewayAdapter = GatewaySdkAdapter<LanguageModelV4>;
export const nativeGatewaySelection = gatewayAdapterSelection;

export function chatGatewaySelection(owner: string): GatewaySelection {
  const sdk = owner === 'openai' ? 'openai' : owner === 'deepseek' ? 'deepseek' : 'openrouter';
  return { api: 'chat', sdk: gatewaySdkRegistered(sdk) ? sdk : 'openrouter' };
}

export function createGatewaySdkModel(
  selection: GatewaySelection,
  config: GatewaySdkConfig,
  modelId: string,
): LanguageModelV4 {
  const model = createGatewayAdapterModel(selection, config, modelId);
  if (model.specificationVersion !== 'v4') throw new Error('Native Gateway SDK adapters must return a V4 model.');
  return model;
}
