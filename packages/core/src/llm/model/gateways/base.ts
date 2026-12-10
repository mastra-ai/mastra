/**
 * Base class for model gateway providers
 * Gateways fetch provider configurations and build URLs for model access
 */

import type { LanguageModelV2, LanguageModelV2CallOptions } from '@ai-sdk/provider-v5';
import type { LanguageModelV3 } from '@ai-sdk/provider-v6';
import type { LanguageModelV4 } from '@ai-sdk/provider-v7';
import type { StreamTransport } from '../../../stream/types';
import type { OpenAITransport, ResponsesWebSocketOptions } from '../provider-options.js';

/**
 * Per-model provider override sourced from a models.dev model's `provider` block.
 * Lets a single provider serve individual models over a different endpoint / request
 * shape / SDK than the provider default (e.g. a model served over the OpenAI
 * Responses API while the provider default is chat-completions).
 */
export interface ModelProviderOverride {
  api?: string; // Base API URL for this model (may contain ${ENV} templates)
  shape?: 'responses' | 'completions'; // Request shape to use for this model
  npm?: string; // SDK package to use for this model
}

/** Prices in USD per 1 million tokens, one per token kind. */
export interface ModelPricingRates {
  input?: number;
  output?: number;
  cache_read?: number;
  cache_write?: number;
  reasoning?: number;
  input_audio?: number;
  output_audio?: number;
}

/** Rates that apply once the input reaches `tier.size` tokens (long-context pricing). */
export interface ModelPricingTier extends ModelPricingRates {
  tier: { type?: 'context'; size: number };
}

/**
 * What one model costs. Same shape as a models.dev model's `cost`, so prices can be copied
 * from models.dev or a provider's price page as they are.
 */
export interface ModelPricing extends ModelPricingRates {
  tiers?: ModelPricingTier[];
}

export interface ProviderConfig {
  url?: string;
  apiKeyHeader?: string;
  apiKeyEnvVar: string | string[];
  name: string;
  models: string[];
  /** ISO release dates keyed by model ID, when the catalog supplies them. */
  modelReleaseDates?: Record<string, string>;
  docUrl?: string; // Optional documentation URL
  gateway: string;
  npm?: string; // NPM package name from models.dev (e.g., "@ai-sdk/anthropic")
  // Per-model overrides (endpoint/shape/SDK) keyed by model id, when a provider
  // serves some models differently than its default (models.dev model `provider`).
  modelOverrides?: Record<string, ModelProviderOverride>;
  // Model ids the upstream provider has marked deprecated. These stay in `models`
  // so existing configs keep type-checking and keep their capability/override data;
  // surfaces that offer models for *new* selection should de-emphasize or hide them.
  deprecatedModels?: string[];
  // Prices keyed by model id, for models that models.dev does not list (private deployments,
  // resellers). `@mastra/observability` uses them for cost metrics before models.dev prices.
  pricing?: Record<string, ModelPricing>;
}

/**
 * Compact capability data collected from gateways during generation.
 * Each provider maps to a list of model IDs that support a capability.
 */
export type AttachmentCapabilities = Record<string, string[]>;
export type TemperatureCapabilities = Record<string, string[]>;
export type StructuredOutputCapabilities = Record<string, string[]>;

/** A reasoning control a model accepts, as published by models.dev `reasoning_options`. */
export type ModelReasoningOption =
  | { type: 'effort'; values: string[] }
  | { type: 'budget_tokens'; min?: number; max?: number }
  | { type: 'toggle' };

/** Provider ID → model ID → the reasoning controls that model accepts. */
export type ReasoningCapabilities = Record<string, Record<string, ModelReasoningOption[]>>;

/**
 * Union type for language models that can be returned by gateways.
 * Supports AI SDK v5 (LanguageModelV2), v6 (LanguageModelV3), and v7 (LanguageModelV4).
 */
export type GatewayLanguageModel = LanguageModelV2 | LanguageModelV3 | LanguageModelV4;
export type GatewayModelRequest = {
  modelId: string;
  providerId: string;
  apiKey: string;
  headers?: Record<string, string>;
  transport?: OpenAITransport;
  responsesWebSocket?: ResponsesWebSocketOptions;
  api?: 'chat' | 'responses';
};

/** A request-dependent choice made before the router caches or adapts the actual SDK model. */
export type GatewayModelSelection = {
  cacheKey: string;
  resolve(request: GatewayModelRequest): Promise<GatewayLanguageModel> | GatewayLanguageModel;
};
export type GatewayStreamTransportHandle = Pick<StreamTransport, 'type' | 'close'>;

/** @internal Stream transport handle attached by gateways that own custom streaming transports. */
export const MASTRA_GATEWAY_STREAM_TRANSPORT = Symbol.for('@mastra/core.gatewayStreamTransport');

export type GatewayLanguageModelWithStreamTransport = GatewayLanguageModel & {
  [MASTRA_GATEWAY_STREAM_TRANSPORT]?: GatewayStreamTransportHandle;
};

export type GatewayAuthSource = 'explicit' | 'gateway' | 'legacy';

export type GatewayAuthRequest = {
  gatewayId: string;
  providerId: string;
  modelId: string;
  routerId: string;
};

export type GatewayAuthResult = {
  apiKey?: string;
  bearerToken?: string;
  headers?: Record<string, string>;
  source?: GatewayAuthSource;
};

export interface MastraModelGatewayInterface {
  /**
   * Unique identifier for the gateway
   * This ID is used as the prefix for all providers from this gateway (e.g., "netlify/anthropic")
   * Exception: models.dev is a provider registry and doesn't use a prefix
   */
  readonly id: string;

  /**
   * Name of the gateway provider
   */
  readonly name: string;

  /**
   * Get the gateway ID. Optional for plain object gateways; defaults to `id`.
   * @deprecated Use `id` instead.
   * @returns The gateway ID.
   */
  getId?(): string;

  /**
   * Whether this gateway should be enabled for the current runtime.
   * Disabled gateways are skipped when syncing and filtered out when reading cached registry data.
   * Optional for plain object gateways; defaults to `true`.
   */
  shouldEnable?(): boolean;

  /**
   * Whether this gateway claims the given model/router id even when the id is
   * not prefixed with the gateway's own id (e.g. a bare `anthropic/...` id that
   * this gateway can authenticate via OAuth/stored credentials).
   * Checked after exact prefix matching but before the models.dev registry
   * fallback. Optional; defaults to `false`.
   */
  handlesModel?(modelId: string): boolean;

  /**
   * Fetch provider configurations from the gateway.
   * Should return providers in the standard format.
   */
  fetchProviders(): Promise<Record<string, ProviderConfig>>;

  /**
   * Build the URL for a specific model/provider combination
   * @param modelId Full model ID (e.g., "openai/gpt-4o" or "netlify/openai/gpt-4o")
   * @param envVars Environment variables available
   * @returns URL string if this gateway can handle the model, false otherwise
   */
  buildUrl(modelId: string, envVars: Record<string, string>): string | undefined | Promise<string | undefined>;

  getApiKey(modelId: string): Promise<string>;

  /**
   * Resolve auth before falling back to getApiKey/env behavior.
   */
  resolveAuth?(request: GatewayAuthRequest): Promise<GatewayAuthResult | undefined> | GatewayAuthResult | undefined;

  /**
   * Resolve a language model from the gateway.
   * Supports returning LanguageModelV2 (AI SDK v5), LanguageModelV3 (AI SDK v6), or LanguageModelV4 (AI SDK v7).
   */
  resolveLanguageModel(args: GatewayModelRequest): Promise<GatewayLanguageModel> | GatewayLanguageModel;

  /** Optional request-aware selection; the router still owns model caching and SDK version adaptation. */
  selectLanguageModel?(
    request: GatewayModelRequest,
    options?: LanguageModelV2CallOptions,
  ): Promise<GatewayModelSelection> | GatewayModelSelection;

  /**
   * Custom serialization for tracing/observability spans.
   * Gateways typically hold credentials (apiKey, OAuth tokens, customFetch
   * closures that capture secrets). The base implementation exposes only
   * the gateway identity so subclasses are safe by default.
   */
  serializeForSpan?(): { id: string; name: string } & Record<string, unknown>;
}

export abstract class MastraModelGateway implements MastraModelGatewayInterface {
  abstract readonly id: string;
  abstract readonly name: string;

  getId(): string {
    return this.id;
  }

  shouldEnable(): boolean {
    return true;
  }

  handlesModel(_modelId: string): boolean {
    return false;
  }

  abstract fetchProviders(): Promise<Record<string, ProviderConfig>>;

  abstract buildUrl(modelId: string, envVars: Record<string, string>): string | undefined | Promise<string | undefined>;

  abstract getApiKey(modelId: string): Promise<string>;

  abstract resolveLanguageModel(args: {
    modelId: string;
    providerId: string;
    apiKey: string;
    headers?: Record<string, string>;
    transport?: OpenAITransport;
    responsesWebSocket?: ResponsesWebSocketOptions;
    api?: 'chat' | 'responses';
  }): Promise<GatewayLanguageModel> | GatewayLanguageModel;

  serializeForSpan(): { id: string; name: string } {
    return { id: this.id, name: this.name };
  }
}
