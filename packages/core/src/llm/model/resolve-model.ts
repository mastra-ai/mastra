/** Docs for this @mastra/core version are bundled at node_modules/@mastra/core/dist/docs/SKILL.md. Read it before guessing APIs from these types. */

import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import type { LanguageModelV3 } from '@ai-sdk/provider-v6';
import type { LanguageModelV4 } from '@ai-sdk/provider-v7';
import type { Mastra } from '../../mastra';
import { RequestContext } from '../../request-context';
import type { DynamicArgument } from '../../types';
import { resolveDynamicArgument } from '../../utils/dynamic-argument';
import { AISDKV4LegacyLanguageModel } from './aisdk/v4/model';
import { AISDKV5LanguageModel } from './aisdk/v5/model';
import { AISDKV6LanguageModel } from './aisdk/v6/model';
import { AISDKV7LanguageModel } from './aisdk/v7/model';
import { ModelRouterLanguageModel } from './router';
import type {
  IdentifiedModelConfig,
  MastraModelConfig,
  OpenAICompatibleConfig,
  MastraLanguageModel,
  MastraLegacyLanguageModel,
} from './shared.types';

/**
 * Type guard to check if a model config is an OpenAICompatibleConfig object
 * @internal
 */
/** Whether a model config is a `{ model, id }` labeled model. */
function isIdentifiedModelConfig(modelConfig: unknown): modelConfig is IdentifiedModelConfig {
  return (
    modelConfig !== null &&
    typeof modelConfig === 'object' &&
    !('specificationVersion' in modelConfig) &&
    'model' in modelConfig &&
    'id' in modelConfig &&
    typeof modelConfig.id === 'string' &&
    Boolean(modelConfig.model)
  );
}

export function isOpenAICompatibleObjectConfig(
  modelConfig:
    | MastraModelConfig
    | (({
        requestContext,
        mastra,
      }: {
        requestContext: RequestContext;
        mastra?: Mastra;
      }) => MastraModelConfig | Promise<MastraModelConfig>),
): modelConfig is OpenAICompatibleConfig {
  if (modelConfig === null || typeof modelConfig !== 'object') return false;
  if ('specificationVersion' in modelConfig) return false;
  // Check for OpenAICompatibleConfig - it should have either:
  // 1. 'id' field (but NOT 'model' - that's ModelWithRetries)
  // 2. Both 'providerId' and 'modelId' fields
  if (!('model' in modelConfig)) {
    if ('providerId' in modelConfig && 'modelId' in modelConfig) {
      return typeof modelConfig.providerId === 'string' && typeof modelConfig.modelId === 'string';
    }
    if ('id' in modelConfig) return typeof modelConfig.id === 'string';
  }
  return false;
}

/**
 * Resolves a model configuration to a LanguageModel instance.
 * Supports:
 * - Magic strings like "openai/gpt-4o"
 * - Config objects like { id: "openai/gpt-4o", apiKey: "..." }
 * - Direct LanguageModel instances
 * - Dynamic functions that return any of the above
 *
 * @param modelConfig The model configuration
 * @param requestContext Optional request context for dynamic resolution
 * @param mastra Optional Mastra instance for dynamic resolution
 * @returns A resolved LanguageModel instance
 *
 * @example
 * ```typescript
 * // String resolution
 * const model = await resolveModelConfig("openai/gpt-4o");
 *
 * // Config object resolution
 * const model = await resolveModelConfig({
 *   id: "openai/gpt-4o",
 *   apiKey: "sk-..."
 * });
 *
 * // Dynamic resolution
 * const model = await resolveModelConfig(
 *   ({ requestContext }) => requestContext.get("preferredModel")
 * );
 * ```
 */
export async function resolveModelConfig(
  modelConfig: DynamicArgument<MastraModelConfig>,
  requestContext: RequestContext = new RequestContext(),
  mastra?: Mastra,
): Promise<MastraLanguageModel | MastraLegacyLanguageModel> {
  // If it's a function, resolve it first
  modelConfig = await resolveDynamicArgument<MastraModelConfig>(modelConfig, { requestContext, mastra });

  if (isIdentifiedModelConfig(modelConfig)) {
    const resolved = await resolveModelConfig(modelConfig.model, requestContext, mastra);
    if ('specificationVersion' in resolved && resolved.specificationVersion !== 'v1') {
      (resolved as MastraLanguageModel).id = modelConfig.id;
    }
    return resolved;
  }

  // Filter out custom language model instances
  // TODO need a better trick, maybe symbol
  if (
    modelConfig instanceof ModelRouterLanguageModel ||
    modelConfig instanceof AISDKV4LegacyLanguageModel ||
    modelConfig instanceof AISDKV5LanguageModel ||
    modelConfig instanceof AISDKV6LanguageModel ||
    modelConfig instanceof AISDKV7LanguageModel
  ) {
    return modelConfig;
  }

  // If it's already a LanguageModel, wrap it with the appropriate wrapper
  if (
    modelConfig !== null &&
    (typeof modelConfig === 'object' || typeof modelConfig === 'function') &&
    'specificationVersion' in modelConfig
  ) {
    if (modelConfig.specificationVersion === 'v2') {
      return new AISDKV5LanguageModel(modelConfig as LanguageModelV2);
    }
    if (modelConfig.specificationVersion === 'v3') {
      return new AISDKV6LanguageModel(modelConfig as LanguageModelV3);
    }
    if (modelConfig.specificationVersion === 'v4') {
      return new AISDKV7LanguageModel(modelConfig as LanguageModelV4);
    }
    if (modelConfig.specificationVersion === 'v1') {
      // Wrap legacy v1 models so the underlying SDK client (and any
      // enumerable config) does not leak into observability spans.
      return new AISDKV4LegacyLanguageModel(modelConfig);
    }
    // Unknown specificationVersion from a third-party provider (e.g. ollama-ai-provider-v2).
    // If the model has doStream/doGenerate methods, wrap it as a modern model
    // to prevent the stream()/streamLegacy() catch-22 where neither method accepts the model.
    if (typeof (modelConfig as any).doStream === 'function' && typeof (modelConfig as any).doGenerate === 'function') {
      return new AISDKV5LanguageModel(modelConfig as unknown as LanguageModelV2);
    }
    return modelConfig as MastraLanguageModel;
  }

  const gatewayRecord = mastra?.listGateways();
  const customGateways = gatewayRecord ? Object.values(gatewayRecord) : undefined;

  // If it's a string (magic string like "openai/gpt-4o") or OpenAICompatibleConfig, create ModelRouterLanguageModel
  if (typeof modelConfig === 'string' || isOpenAICompatibleObjectConfig(modelConfig)) {
    return new ModelRouterLanguageModel(modelConfig, customGateways);
  }

  throw new Error('Invalid model configuration provided');
}
