import type {
  EmbedManyResult as AiEmbedManyResult,
  EmbedResult as AiEmbedResult,
  CoreAssistantMessage as AiCoreAssistantMessage,
  CoreMessage as AiCoreMessage,
  CoreSystemMessage as AiCoreSystemMessage,
  CoreToolMessage as AiCoreToolMessage,
  CoreUserMessage as AiCoreUserMessage,
  UIMessage,
  streamText,
  streamObject,
  generateText,
  generateObject,
  StreamTextOnFinishCallback,
  StreamObjectOnFinishCallback,
} from '@internal/ai-sdk-v4';
import type { SystemModelMessage } from '@internal/ai-sdk-v5';

import type { ObservabilityContext } from '../observability';
import type { RequestContext } from '../request-context';
import type { Run } from '../run/types';
import type { StandardSchemaWithJSON } from '../schema';
import type { CoreTool } from '../tools/types';
import type { ProviderModelsMap as GeneratedProviderModelsMap } from './model/provider-types.generated.js';
import type { MastraLanguageModel } from './model/shared.types';

export type LanguageModel = MastraLanguageModel;

export type CoreMessage = AiCoreMessage;

export type CoreSystemMessage = AiCoreSystemMessage;

export type CoreAssistantMessage = AiCoreAssistantMessage;

export type CoreUserMessage = AiCoreUserMessage;

export type CoreToolMessage = AiCoreToolMessage;

export type EmbedResult<T> = AiEmbedResult<T>;

export type EmbedManyResult<T> = AiEmbedManyResult<T>;

export type BaseStructuredOutputType = 'string' | 'number' | 'boolean' | 'date';

export type StructuredOutputType = 'array' | 'string' | 'number' | 'object' | 'boolean' | 'date';

export type StructuredOutputArrayItem =
  | {
      type: BaseStructuredOutputType;
    }
  | {
      type: 'object';
      items: StructuredOutput;
    };

export type StructuredOutput = {
  [key: string]:
    | {
        type: BaseStructuredOutputType;
      }
    | {
        type: 'object';
        items: StructuredOutput;
      }
    | {
        type: 'array';
        items: StructuredOutputArrayItem;
      };
};

export type {
  GenerateReturn,
  StreamReturn,
  GenerateObjectResult,
  GenerateTextResult,
  StreamObjectResult,
  StreamTextResult,
} from './model/base.types';
export type {
  TripwireProperties,
  IdentifiedModelConfig,
  MastraModelConfig,
  OpenAICompatibleConfig,
  WidenModelId,
  WidenedMastraModelConfig,
} from './model/shared.types';
export { ModelRouterLanguageModel, defaultGateways } from './model/router';
export {
  GatewayRegistry,
  PROVIDER_REGISTRY,
  parseModelString,
  getProviderConfig,
  getModelReasoningOptions,
  modelSupportsAttachments,
  modelSupportsStructuredOutput,
  modelSupportsTemperature,
} from './model/provider-registry.js';
export type { AttachmentCapabilities, ModelReasoningOption } from './model/provider-registry.js';

/**
 * Map of provider ID to the models that provider serves.
 *
 * Declared as an interface so it can be extended through declaration merging.
 * Custom gateways register their providers and models by augmenting this module,
 * which flows through to {@link Provider}, {@link ModelForProvider} and
 * {@link ModelRouterModelId}:
 *
 * ```ts
 * import '@mastra/core/llm';
 *
 * declare module '@mastra/core/llm' {
 *   interface ProviderModelsMap {
 *     'my-provider': readonly ['model-1', 'model-2'];
 *   }
 * }
 * ```
 */
export interface ProviderModelsMap extends GeneratedProviderModelsMap {}

/**
 * Union type of all registered provider IDs, including augmented ones.
 */
export type Provider = keyof ProviderModelsMap;

/**
 * Model IDs served by a specific provider.
 * Example: `ModelForProvider<'openai'>` = `'gpt-4o' | 'gpt-4-turbo' | ...`
 */
export type ModelForProvider<P extends Provider> = ProviderModelsMap[P][number];

/**
 * Full `provider/model` paths, e.g. `"openai/gpt-4o"`.
 */
export type ModelRouterModelId =
  | {
      [P in Provider]: `${P}/${ProviderModelsMap[P][number]}`;
    }[Provider]
  | `mastra/${ProviderModelsMap['openrouter'][number]}`
  | (string & {});
export { resolveModelConfig } from './model/resolve-model';

export type OutputType = StructuredOutput | StandardSchemaWithJSON | undefined;

export type SystemMessage =
  | string
  | string[]
  | CoreSystemMessage
  | SystemModelMessage
  | CoreSystemMessage[]
  | SystemModelMessage[];

type GenerateTextOptions = Parameters<typeof generateText>[0];
type StreamTextOptions = Parameters<typeof streamText>[0];
type GenerateObjectOptions = Parameters<typeof generateObject>[0];
type StreamObjectOptions = Parameters<typeof streamObject>[0];

type MastraCustomLLMOptionsKeys =
  | 'messages'
  | 'tools'
  | 'model'
  | 'onStepFinish'
  | 'experimental_output'
  | 'messages'
  | 'onFinish'
  | 'output';

export type DefaultLLMTextOptions = Omit<GenerateTextOptions, MastraCustomLLMOptionsKeys>;
export type DefaultLLMTextObjectOptions = Omit<GenerateObjectOptions, MastraCustomLLMOptionsKeys>;
export type DefaultLLMStreamOptions = Omit<StreamTextOptions, MastraCustomLLMOptionsKeys>;
export type DefaultLLMStreamObjectOptions = Omit<StreamObjectOptions, MastraCustomLLMOptionsKeys>;

type MastraCustomLLMOptions<Z extends StandardSchemaWithJSON | undefined = undefined> = ObservabilityContext & {
  tools?: Record<string, CoreTool>;
  onStepFinish?: (step: unknown) => Promise<void> | void;
  experimental_output?: Z;
  threadId?: string;
  resourceId?: string;
  requestContext: RequestContext;
} & Run;

export type LLMTextOptions<Z extends StandardSchemaWithJSON | undefined = undefined> = {
  messages: UIMessage[] | CoreMessage[];
} & MastraCustomLLMOptions<Z> &
  DefaultLLMTextOptions;

export type LLMTextObjectOptions<T extends StandardSchemaWithJSON | undefined = undefined> = LLMTextOptions<T> &
  DefaultLLMTextObjectOptions & {
    structuredOutput: StandardSchemaWithJSON | StructuredOutput;
  };

export type LLMStreamOptions<Z extends StandardSchemaWithJSON | undefined = undefined> = {
  output?: OutputType | Z;
  onFinish?: StreamTextOnFinishCallback<any>;
} & MastraCustomLLMOptions<Z> &
  DefaultLLMStreamOptions;

export type LLMInnerStreamOptions<Z extends StandardSchemaWithJSON | undefined = undefined> = {
  messages: UIMessage[] | CoreMessage[];
} & MastraCustomLLMOptions<Z> &
  DefaultLLMStreamOptions;

export type LLMStreamObjectOptions<Z extends StandardSchemaWithJSON | undefined = undefined> = {
  structuredOutput: StandardSchemaWithJSON | StructuredOutput;
  onFinish?: StreamObjectOnFinishCallback<any>;
} & LLMInnerStreamOptions<Z> &
  DefaultLLMStreamObjectOptions;

export type {
  ProviderConfig,
  ModelPricing,
  ModelPricingRates,
  ModelPricingTier,
  GatewayLanguageModel,
  MastraModelGatewayInterface,
  GatewayAuthRequest,
  GatewayAuthResult,
} from './model/gateways/base';
export {
  MastraModelGateway,
  NetlifyGateway,
  ModelsDevGateway,
  AzureOpenAIGateway,
  MastraGateway,
  findGatewayForModel,
  getGatewayId,
} from './model/gateways';
export type {
  AzureAccessToken,
  AzureOpenAIGatewayConfig,
  AzureTokenCredential,
  MastraGatewayConfig,
  MastraGatewayCredits,
} from './model/gateways';
export { GATEWAY_AUTH_HEADER } from './model/gateways/constants';
export { resolveModelAuth, type ResolveModelAuthArgs } from './model/model-auth-resolver';

export { ModelRouterEmbeddingModel, type EmbeddingModelId, EMBEDDING_MODELS, type EmbeddingModelInfo } from './model';
