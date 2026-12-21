/** Docs for this @mastra/core version are bundled at node_modules/@mastra/core/dist/docs/SKILL.md. Read it before guessing APIs from these types. */

import type { LanguageModelV2, LanguageModelV2CallOptions, SharedV2ProviderOptions } from '@ai-sdk/provider-v5';
import type { LanguageModelV3, LanguageModelV3CallOptions, SharedV3ProviderOptions } from '@ai-sdk/provider-v6';
import type { LanguageModelV4, LanguageModelV4CallOptions, SharedV4ProviderOptions } from '@ai-sdk/provider-v7';
import type { LanguageModelV1 } from '@internal/ai-sdk-v4';
import type { JSONSchema7 } from 'json-schema';
import type { z } from 'zod/v4';
import type { TracingPolicy } from '../../observability';
import type { StandardSchemaWithJSON, InferStandardSchemaOutput, ZodSchema } from '../../schema';
import type { ScoringData } from './base.types';
import type { ModelRouterModelId } from './provider-registry.js';

// zod v4's `z.infer` reads `_zod.output`, which v3 schemas lack, so v3 needs its own branch. It reads
// `_output` structurally: a v3 schema from a different zod install than core's fails `extends z3.ZodTypeAny`.
// See https://github.com/mastra-ai/mastra/issues/29574
export type inferOutput<Output extends StandardSchemaWithJSON | ZodSchema | JSONSchema7 | undefined = undefined> =
  Output extends StandardSchemaWithJSON
    ? InferStandardSchemaOutput<Output>
    : Output extends z.ZodType
      ? z.infer<Output>
      : Output extends { readonly _output: infer O; readonly _def: unknown }
        ? O
        : Output extends JSONSchema7
          ? unknown
          : undefined;

// Tripwire result extensions
export type TripwireProperties = {
  /** Tripwire data when processing was aborted */
  tripwire?: {
    reason: string;
    retry?: boolean;
    metadata?: unknown;
    processorId?: string;
  };
};

export type ScoringProperties = {
  scoringData?: ScoringData;
};

export type OpenAICompatibleConfig =
  | {
      id: `${string}/${string}`; // Model ID like "openai/gpt-4o" or "custom-provider/my-model"
      url?: string; // Optional custom URL endpoint
      apiKey?: string; // Optional API key (falls back to env vars)
      headers?: Record<string, string>; // Additional headers
      api?: 'chat' | 'responses'; // OpenAI wire API for custom url; defaults to 'chat'
    }
  | {
      providerId: string; // Provider ID like "openai" or "custom-provider"
      modelId: string; // Model ID like "gpt-4o" or "my-model"
      url?: string; // Optional custom URL endpoint
      apiKey?: string; // Optional API key (falls back to env vars)
      headers?: Record<string, string>; // Additional headers
      api?: 'chat' | 'responses'; // OpenAI wire API for custom url; defaults to 'chat'
    };

type DoStreamResultPromiseV2 = PromiseLike<Awaited<ReturnType<LanguageModelV2['doStream']>>>;
type DoStreamResultPromiseV3 = PromiseLike<Awaited<ReturnType<LanguageModelV3['doStream']>>>;
type DoStreamResultPromiseV4 = PromiseLike<Awaited<ReturnType<LanguageModelV4['doStream']>>>;

/** Wrapped V2 model with unified doGenerate/doStream that returns streams */
export type MastraLanguageModelV2 = Omit<LanguageModelV2, 'doGenerate' | 'doStream'> & {
  /** Full `provider/model` ID the model was resolved from, when known (see {@link IdentifiedModelConfig}). */
  id?: string;
  doGenerate: (options: LanguageModelV2CallOptions) => DoStreamResultPromiseV2;
  doStream: (options: LanguageModelV2CallOptions) => DoStreamResultPromiseV2;
};

/** Wrapped V3 model with unified doGenerate/doStream that returns streams */
export type MastraLanguageModelV3 = Omit<LanguageModelV3, 'doGenerate' | 'doStream'> & {
  /** Full `provider/model` ID the model was resolved from, when known (see {@link IdentifiedModelConfig}). */
  id?: string;
  doGenerate: (options: LanguageModelV3CallOptions) => DoStreamResultPromiseV3;
  doStream: (options: LanguageModelV3CallOptions) => DoStreamResultPromiseV3;
};

/** Wrapped V4 model with unified doGenerate/doStream that returns streams */
export type MastraLanguageModelV4 = Omit<LanguageModelV4, 'doGenerate' | 'doStream'> & {
  /** Full `provider/model` ID the model was resolved from, when known (see {@link IdentifiedModelConfig}). */
  id?: string;
  doGenerate: (options: LanguageModelV4CallOptions) => DoStreamResultPromiseV4;
  doStream: (options: LanguageModelV4CallOptions) => DoStreamResultPromiseV4;
};

export type MastraLanguageModelV1 = MastraLegacyLanguageModel;
export type MastraLegacyLanguageModel = LanguageModelV1;

/** Union of modern language models (V2/V3/V4) */
export type MastraLanguageModel = MastraLanguageModelV2 | MastraLanguageModelV3 | MastraLanguageModelV4;

export type SharedProviderOptions = SharedV2ProviderOptions | SharedV3ProviderOptions | SharedV4ProviderOptions;

/**
 * A single model value accepted by `new Agent({ model })` and the per-call `model` option.
 * Any of these forms works:
 *
 * - A model-router ID string `'provider/model'`, e.g. `'openai/gpt-5.6-sol'`. The API key is
 *   read from the provider's environment variable (e.g. `OPENAI_API_KEY`).
 * - An OpenAI-compatible config object: `{ id: 'openai/gpt-5.6-sol', apiKey?, headers? }`, or
 *   `{ providerId, modelId, url?, apiKey? }` for a custom endpoint.
 * - An AI SDK model instance, e.g. `openai('gpt-5.6-sol')` from `@ai-sdk/openai`. AI SDK v4
 *   (`LanguageModelV1`) models only work with `generateLegacy()` / `streamLegacy()`.
 * - An already-wrapped Mastra language model.
 *
 * Agents additionally accept a function returning one of these, and an array of fallbacks
 * (see `AgentConfig.model`).
 *
 * @example
 * ```ts
 * new Agent({ id: 'a', name: 'A', instructions: '...', model: 'openai/gpt-5.6-sol' });
 * new Agent({ id: 'a', name: 'A', instructions: '...', model: { id: 'openai/gpt-5.6-sol', apiKey: process.env.MY_KEY } });
 * ```
 *
 * @see [Models documentation](https://mastra.ai/models)
 */
type BaseModelConfig =
  | LanguageModelV1
  | LanguageModelV2
  | LanguageModelV3
  | LanguageModelV4
  | ModelRouterModelId
  | OpenAICompatibleConfig
  | MastraLanguageModel;

/**
 * A model labeled with the full `provider/model` ID it was built from (including any route
 * prefix such as `mastra/`). Useful when a dynamic model function builds a model instance whose
 * own `provider`/`modelId` fields no longer carry that ID. The resolved model exposes it as `id`.
 */
export type IdentifiedModelConfig = {
  model: BaseModelConfig;
  id: string;
};

/**
 * Every model value accepted by `new Agent({ model })` and the per-call `model` option: a
 * {@link BaseModelConfig} (model-router ID string like `'openai/gpt-5.6-sol'`, OpenAI-compatible
 * config object, or AI SDK model instance), or an {@link IdentifiedModelConfig} `{ model, id }`
 * wrapping one of those.
 *
 * @see [Models documentation](https://mastra.ai/models)
 */
export type MastraModelConfig = BaseModelConfig | IdentifiedModelConfig;

/**
 * Replaces the model-id literal union (`ModelRouterModelId`) inside `T` with plain `string`,
 * leaving every other member (language model objects, config objects, functions, arrays) as-is.
 *
 * Keep `MastraModelConfig` on public config fields so users get autocomplete, but widen with
 * this before merging model values in internal code (`a ?? b`, ternaries, array literals):
 * those expressions make TypeScript subtype-reduce the union, which scales with the number of
 * model-id literals and fails with "union type is too complex" (TS2590) once the registry is
 * large enough. `string` is assignable back to `ModelRouterModelId`, so widened values can
 * still be passed anywhere the public type is expected.
 */
export type WidenModelId<T> = T extends ModelRouterModelId ? string : T;

/** `MastraModelConfig` with model-id literals widened to `string`. See {@link WidenModelId}. */
export type WidenedMastraModelConfig = WidenModelId<MastraModelConfig>;

export type MastraModelOptions = {
  tracingPolicy?: TracingPolicy;
};
