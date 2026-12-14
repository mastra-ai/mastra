import type { GatewayLanguageModel } from './base.js';
import { anthropicGatewayAdapter } from './mastra-adapters/anthropic.js';
import { deepseekGatewayAdapter } from './mastra-adapters/deepseek.js';
import { googleGatewayAdapter } from './mastra-adapters/google.js';
import { openaiGatewayAdapter } from './mastra-adapters/openai.js';
import { xaiGatewayAdapter } from './mastra-adapters/xai.js';
import { createGatewayOpenRouterModel } from './mastra-openrouter.js';

export type GatewayApi = 'chat' | 'responses' | 'messages' | 'generateContent';
export type GatewaySdk = 'openai' | 'anthropic' | 'xai' | 'deepseek' | 'openrouter' | 'google';
export type GatewaySelection = { api: GatewayApi; sdk: GatewaySdk };
export type GatewaySdkConfig = {
  apiKey: string;
  baseURL: string;
  headers: Record<string, string>;
  fetch?: typeof fetch;
};

export type GatewaySdkAdapter<Model extends GatewayLanguageModel = GatewayLanguageModel> = {
  api: GatewayApi;
  create(config: GatewaySdkConfig, modelId: string, api: GatewayApi): Model;
};

const gatewayAdapters: Partial<Record<GatewaySdk, GatewaySdkAdapter>> = {
  openrouter: { api: 'chat', create: createGatewayOpenRouterModel },
  openai: openaiGatewayAdapter,
  anthropic: anthropicGatewayAdapter,
  xai: xaiGatewayAdapter,
  google: googleGatewayAdapter,
  deepseek: deepseekGatewayAdapter,
};

export function gatewaySdkRegistered(sdk: GatewaySdk): boolean {
  return Object.hasOwn(gatewayAdapters, sdk);
}

/** Catalog ownership only selects a native SDK when its adapter is registered. */
export function gatewayAdapterSelection(owner: string): GatewaySelection {
  const sdk = (owner === 'x-ai' ? 'xai' : owner) as GatewaySdk;
  if (Object.hasOwn(gatewayAdapters, sdk)) return { api: gatewayAdapters[sdk]!.api, sdk };
  return { api: 'chat', sdk: 'openrouter' };
}

export function createGatewayAdapterModel(
  selection: GatewaySelection,
  config: GatewaySdkConfig,
  modelId: string,
): GatewayLanguageModel {
  const adapter = gatewayAdapters[selection.sdk];
  if (!adapter) throw new Error(`No Gateway SDK adapter registered for ${selection.sdk}.`);
  return adapter.create(config, modelId, selection.api);
}
