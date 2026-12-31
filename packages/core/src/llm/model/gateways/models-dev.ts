import { createAlibaba } from '@ai-sdk/alibaba-v7';
import { createAnthropic } from '@ai-sdk/anthropic-v6';
import { createCerebras } from '@ai-sdk/cerebras-v7';
import { createDeepInfra } from '@ai-sdk/deepinfra-v7';
import { createDeepSeek } from '@ai-sdk/deepseek-v7';
import { createGoogleGenerativeAI } from '@ai-sdk/google-v6';
import { createGroq } from '@ai-sdk/groq-v7';
import { createMistral } from '@ai-sdk/mistral-v6';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible-v6';
import { createOpenAI as createOpenAIV6 } from '@ai-sdk/openai-v6';
import { createOpenAI as createOpenAIV7 } from '@ai-sdk/openai-v7';
import { createPerplexity } from '@ai-sdk/perplexity-v6';
import { createTogetherAI } from '@ai-sdk/togetherai-v7';
import { createXai } from '@ai-sdk/xai-v7';
import { createGateway } from '@internal/ai-v6';
import { createOpenRouter } from '@openrouter/ai-sdk-provider-v6';
import { parseModelRouterId } from '../gateway-resolver.js';
import { MastraModelGateway } from './base.js';
import type {
  AttachmentCapabilities,
  GatewayLanguageModel,
  ModelProviderOverride,
  ModelReasoningOption,
  ProviderConfig,
  ReasoningCapabilities,
  StructuredOutputCapabilities,
  TemperatureCapabilities,
} from './base.js';
import { EXCLUDED_PROVIDERS, MASTRA_USER_AGENT, PROVIDERS_WITH_INSTALLED_PACKAGES } from './constants.js';
import { applyOpencodeSessionHeader } from './opencode-session-header.js';
import { interpolateUrlTemplate } from './url-template.js';

interface ModelsDevModelInfo {
  id: string;
  name?: string;
  status?: string;
  release_date?: string;
  modalities?: { input?: string[]; output?: string[] };
  attachment?: boolean;
  temperature?: boolean;
  structured_output?: boolean;
  // Per-model endpoint/shape/SDK override (models.dev model `provider` block).
  provider?: { api?: string; shape?: 'responses' | 'completions'; npm?: string };
  [key: string]: unknown;
}

function stringItems(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];
}

function isOptionalNumber(value: unknown): value is number | undefined {
  return value === undefined || typeof value === 'number';
}

function toReasoningOption(raw: unknown): ModelReasoningOption | undefined {
  if (!raw || typeof raw !== 'object' || !('type' in raw)) return undefined;
  if (raw.type === 'toggle') return { type: 'toggle' };
  if (raw.type === 'effort') {
    const values = 'values' in raw ? stringItems(raw.values) : [];
    return values.length > 0 ? { type: 'effort', values } : undefined;
  }
  if (raw.type === 'budget_tokens') {
    const min = 'min' in raw ? raw.min : undefined;
    const max = 'max' in raw ? raw.max : undefined;
    if (!isOptionalNumber(min) || !isOptionalNumber(max)) return undefined;
    return { type: 'budget_tokens', ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) };
  }
  return undefined;
}

function parseReasoningOptions(raw: unknown): ModelReasoningOption[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(toReasoningOption).filter(option => option !== undefined);
}

interface ModelsDevProviderInfo {
  id: string;
  name: string;
  models: Record<string, ModelsDevModelInfo>;
  env?: string[]; // Array of env var names
  api?: string; // Base API URL
  npm?: string; // NPM package name
  doc?: string; // Documentation URL
}

interface ModelsDevResponse {
  [providerId: string]: ModelsDevProviderInfo;
}

function selectApiKeyEnvVar({ envVars, providerId }: { envVars?: string[]; providerId: string }): string {
  const fallbackEnvVar = `${providerId.toUpperCase().replace(/-/g, '_')}_API_KEY`;
  if (!envVars?.length) return fallbackEnvVar;

  const suffixPreferences = ['_API_TOKEN', '_API_KEY', '_TOKEN', '_KEY', '_PAT'];

  for (const suffix of suffixPreferences) {
    const preferredEnvVar = envVars.find(envVar => envVar.endsWith(suffix));
    if (preferredEnvVar) return preferredEnvVar;
  }

  return envVars[0] || fallbackEnvVar;
}

function resolveApiKeyFromEnv(apiKeyEnvVar: ProviderConfig['apiKeyEnvVar']): string | undefined {
  const envVars = Array.isArray(apiKeyEnvVar) ? apiKeyEnvVar : [apiKeyEnvVar];

  for (const envVar of envVars) {
    const apiKey = process.env[envVar];
    if (apiKey) return apiKey;
  }
}

// Provider-specific overrides for URL, npm package, and other config.
// These take priority over what models.dev returns (e.g. correct base URLs, SDK packages).
// This constant is ONLY used during generation in fetchProviders() to determine
// which providers from models.dev should be included in the registry.
// At runtime, buildUrl() and buildHeaders() use the pre-generated PROVIDER_REGISTRY instead.
const PROVIDER_OVERRIDES: Record<string, Partial<ProviderConfig>> = {
  'cloudflare-ai-gateway': {
    url: 'https://gateway.ai.cloudflare.com/v1/${CLOUDFLARE_ACCOUNT_ID}/${CLOUDFLARE_GATEWAY_ID}/compat',
    apiKeyEnvVar: 'CLOUDFLARE_API_TOKEN',
    npm: '@ai-sdk/openai-compatible',
    modelOverrides: {},
  },
  cohere: {
    url: 'https://api.cohere.ai/compatibility/v1',
    apiKeyEnvVar: 'COHERE_API_KEY',
    npm: '@ai-sdk/openai-compatible',
    modelOverrides: {},
  },
  google: {
    apiKeyEnvVar: ['GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
  },
  mistral: {
    url: 'https://api.mistral.ai/v1',
  },
  groq: {
    url: 'https://api.groq.com/openai/v1',
  },
  // moonshotai uses Anthropic-compatible API, not OpenAI-compatible
  moonshotai: {
    url: 'https://api.moonshot.ai/anthropic/v1',
    npm: '@ai-sdk/anthropic',
  },
  // moonshotai-cn (China version) also uses Anthropic-compatible API
  'moonshotai-cn': {
    url: 'https://api.moonshot.cn/anthropic/v1',
    npm: '@ai-sdk/anthropic',
  },
};

function readBaseUrlOverride(providerId: string, envVars?: typeof process.env): string | undefined {
  const baseUrlEnvVar = `${providerId.toUpperCase().replace(/-/g, '_')}_BASE_URL`;
  return envVars?.[baseUrlEnvVar] || process.env[baseUrlEnvVar];
}

export class ModelsDevGateway extends MastraModelGateway {
  readonly id = 'models.dev';
  readonly name = 'models.dev';

  private providerConfigs: Record<string, ProviderConfig> = {};
  private attachmentCapabilities: AttachmentCapabilities = {};
  private temperatureCapabilities: TemperatureCapabilities = {};
  private structuredOutputCapabilities: StructuredOutputCapabilities = {};
  private reasoningCapabilities: ReasoningCapabilities = {};

  constructor(providerConfigs?: Record<string, ProviderConfig>) {
    super();
    if (providerConfigs) this.providerConfigs = providerConfigs;
  }

  async fetchProviders(): Promise<Record<string, ProviderConfig>> {
    const response = await fetch('https://models.dev/api.json');
    if (!response.ok) {
      throw new Error(`Failed to fetch from models.dev: ${response.statusText}`);
    }

    const data = (await response.json()) as ModelsDevResponse;

    // Reset capability maps so removed providers/models are not retained across syncs
    this.attachmentCapabilities = {};
    this.temperatureCapabilities = {};
    this.structuredOutputCapabilities = {};
    this.reasoningCapabilities = {};

    const providerConfigs: Record<string, ProviderConfig> = {};

    for (const [providerId, providerInfo] of Object.entries(data)) {
      // Skip excluded providers
      if (EXCLUDED_PROVIDERS.includes(providerId)) continue;
      // Skip non-provider entries (if any)
      if (!providerInfo || typeof providerInfo !== 'object' || !providerInfo.models) continue;

      // Use provider ID as-is (keep hyphens for consistency)
      const normalizedId = providerId;

      // Check if this is OpenAI-compatible based on npm package or overrides
      const isOpenAICompatible =
        providerInfo.npm === '@ai-sdk/openai-compatible' ||
        providerInfo.npm === '@ai-sdk/gateway' || // Vercel AI Gateway is OpenAI-compatible
        normalizedId in PROVIDER_OVERRIDES;

      // these have their ai sdk provider package installed and don't use openai-compat
      const hasInstalledPackage = PROVIDERS_WITH_INSTALLED_PACKAGES.includes(providerId);

      // Also include providers that have an API URL and env vars (likely OpenAI-compatible)
      const hasApiAndEnv = providerInfo.api && providerInfo.env && providerInfo.env.length > 0;

      if (isOpenAICompatible || hasInstalledPackage || hasApiAndEnv) {
        // Get model IDs from the models object.
        //
        // Deprecated models are retained rather than dropped. On models.dev,
        // `status: 'deprecated'` means "still served, scheduled for retirement" —
        // not "removed". Filtering them out here would break existing users: the
        // generated model-id union would stop type-checking their configured model,
        // and the model would silently lose its capability flags and per-model
        // endpoint/shape overrides (i.e. it would route with provider defaults).
        // They are reported separately via `deprecatedModels` so surfaces that
        // offer models for *new* selection can hide or mark them.
        const allModels = Object.entries(providerInfo.models);
        const modelIds = allModels.map(([modelId]) => modelId).sort();
        const modelReleaseDates = Object.fromEntries(
          allModels.flatMap(([modelId, info]) =>
            typeof info?.release_date === 'string' && info.release_date ? [[modelId, info.release_date]] : [],
          ),
        );
        const deprecatedModelIds = allModels
          .filter(([, modelInfo]) => modelInfo?.status === 'deprecated')
          .map(([modelId]) => modelId)
          .sort();

        // Collect model IDs that support attachments
        const attachmentModels = allModels
          .filter(([, modelInfo]) => modelInfo?.attachment === true)
          .map(([modelId]) => modelId)
          .sort();

        // Collect model IDs that support temperature sampling
        const temperatureModels = allModels
          .filter(([, modelInfo]) => modelInfo?.temperature === true)
          .map(([modelId]) => modelId)
          .sort();

        const structuredOutputModels = allModels
          .filter(([, modelInfo]) => modelInfo?.structured_output === true)
          .map(([modelId]) => modelId)
          .sort();

        const reasoningByModel: Record<string, ModelReasoningOption[]> = {};
        for (const [modelId, modelInfo] of allModels) {
          const reasoningOptions = parseReasoningOptions(modelInfo?.reasoning_options);
          if (reasoningOptions.length > 0) reasoningByModel[modelId] = reasoningOptions;
        }

        // Collect per-model endpoint/shape/SDK overrides. Some providers serve
        // individual models over a different endpoint or request shape than the
        // provider default (e.g. OpenAI Responses vs chat-completions).
        const catalogModelOverrides: Record<string, ModelProviderOverride> = {};
        for (const [modelId, modelInfo] of allModels) {
          const ov = modelInfo?.provider;
          if (ov && (ov.api || ov.shape || ov.npm)) {
            catalogModelOverrides[modelId] = { api: ov.api, shape: ov.shape, npm: ov.npm };
          }
        }

        // Get the API URL - overrides take priority over models.dev data
        const url = PROVIDER_OVERRIDES[normalizedId]?.url || providerInfo.api;

        // Skip if we don't have a URL
        if (!hasInstalledPackage && !url) {
          continue;
        }

        // Prefer auth-like env vars over identifiers already consumed by the URL template.
        const apiKeyEnvVar =
          PROVIDER_OVERRIDES[normalizedId]?.apiKeyEnvVar ||
          selectApiKeyEnvVar({
            envVars: providerInfo.env,
            providerId: normalizedId,
          });

        // Determine the API key header (special case for Anthropic)
        const apiKeyHeader = !hasInstalledPackage
          ? PROVIDER_OVERRIDES[normalizedId]?.apiKeyHeader || 'Authorization'
          : undefined;

        const npm = PROVIDER_OVERRIDES[normalizedId]?.npm ?? providerInfo.npm;
        const modelOverrides = PROVIDER_OVERRIDES[normalizedId]?.modelOverrides ?? catalogModelOverrides;
        providerConfigs[normalizedId] = {
          url,
          apiKeyEnvVar,
          apiKeyHeader,
          name: providerInfo.name || providerId.charAt(0).toUpperCase() + providerId.slice(1),
          models: modelIds,
          ...(Object.keys(modelReleaseDates).length > 0 ? { modelReleaseDates } : {}),
          docUrl: providerInfo.doc, // Include documentation URL if available
          gateway: `models.dev`,
          // Only store npm when it's a non-default SDK (not openai-compatible/gateway) to keep the registry small
          // Overrides take priority (e.g., moonshotai uses @ai-sdk/anthropic, not the openai-compatible listed in models.dev)
          npm: npm !== '@ai-sdk/openai-compatible' && npm !== '@ai-sdk/gateway' ? npm : undefined,
          modelOverrides: Object.keys(modelOverrides).length > 0 ? modelOverrides : undefined,
          deprecatedModels: deprecatedModelIds.length > 0 ? deprecatedModelIds : undefined,
        };
        if (attachmentModels.length > 0) {
          this.attachmentCapabilities[normalizedId] = attachmentModels;
        }
        if (temperatureModels.length > 0) {
          this.temperatureCapabilities[normalizedId] = temperatureModels;
        }
        if (structuredOutputModels.length > 0) {
          this.structuredOutputCapabilities[normalizedId] = structuredOutputModels;
        }
        if (Object.keys(reasoningByModel).length > 0) {
          this.reasoningCapabilities[normalizedId] = reasoningByModel;
        }
      }
    }

    // Store for later use in buildUrl and buildHeaders
    this.providerConfigs = providerConfigs;

    return providerConfigs;
  }

  /**
   * Return attachment capabilities collected during the last `fetchProviders()` call.
   * Maps provider ID → list of model IDs that support attachments.
   */
  getAttachmentCapabilities(): AttachmentCapabilities {
    return this.attachmentCapabilities;
  }

  getTemperatureCapabilities(): TemperatureCapabilities {
    return this.temperatureCapabilities;
  }

  getStructuredOutputCapabilities(): StructuredOutputCapabilities {
    return this.structuredOutputCapabilities;
  }

  getReasoningCapabilities(): ReasoningCapabilities {
    return this.reasoningCapabilities;
  }

  /**
   * Whether this model's endpoint is moved away from the provider's registry URL, by a
   * `<PROVIDER>_BASE_URL` env var or a per-model API override.
   * @internal
   */
  _hasEndpointOverride(routerId: string, envVars?: typeof process.env): boolean {
    const { providerId, modelId } = parseModelRouterId(routerId);
    return Boolean(
      this.providerConfigs[providerId]?.modelOverrides?.[modelId]?.api || readBaseUrlOverride(providerId, envVars),
    );
  }

  buildUrl(routerId: string, envVars?: typeof process.env): string | undefined {
    const { providerId, modelId } = parseModelRouterId(routerId);

    const config = this.providerConfigs[providerId];

    // A per-model override may point this model at a different endpoint than the
    // provider default; prefer it when present.
    const perModelApi = config?.modelOverrides?.[modelId]?.api;
    const template = perModelApi ?? config?.url;

    // Explicit <PROVIDER>_BASE_URL override wins, even for providers without a registry url template
    const customBaseUrl = readBaseUrlOverride(providerId, envVars);
    if (customBaseUrl) {
      return customBaseUrl;
    }

    if (!template) {
      return;
    }

    return interpolateUrlTemplate(template, envVars, { rejectBlank: providerId === 'cloudflare-ai-gateway' });
  }

  getApiKey(modelId: string): Promise<string> {
    const [provider, model] = modelId.split('/');
    if (!provider || !model) {
      throw new Error(`Could not identify provider from model id ${modelId}`);
    }
    const config = this.providerConfigs[provider];

    if (!config) {
      throw new Error(`Could not find config for provider ${provider} with model id ${modelId}`);
    }

    const apiKey = resolveApiKeyFromEnv(config.apiKeyEnvVar);

    if (!apiKey || ((provider === 'cloudflare-ai-gateway' || provider === 'cohere') && apiKey.trim() === '')) {
      const envVarDisplay = Array.isArray(config.apiKeyEnvVar) ? config.apiKeyEnvVar.join(' or ') : config.apiKeyEnvVar;
      throw new Error(`Could not find API key process.env.${envVarDisplay} for model id ${modelId}`);
    }

    return Promise.resolve(apiKey);
  }

  async resolveLanguageModel({
    modelId,
    providerId,
    apiKey,
    headers,
  }: {
    modelId: string;
    providerId: string;
    apiKey: string;
    headers?: Record<string, string>;
  }): Promise<GatewayLanguageModel> {
    const baseURL = this.buildUrl(`${providerId}/${modelId}`);

    // OpenCode Go requires an `x-opencode-session` header on inference requests.
    // Applied here so it covers every SDK this provider can route to (the
    // OpenAI-compatible default and an `modelOverrides` entry using
    // `@ai-sdk/anthropic` alike); it is a no-op for every other provider.
    const mastraHeaders = applyOpencodeSessionHeader(providerId, { 'User-Agent': MASTRA_USER_AGENT, ...headers });

    // Per-model override: a model may be served over a different request shape
    // than its provider default (e.g. the OpenAI Responses API while the provider
    // default is chat-completions). Honor `shape` for any provider.
    const override = this.providerConfigs[providerId]?.modelOverrides?.[modelId];
    if (override?.shape === 'responses') {
      return createOpenAIV7({ apiKey, baseURL, headers: mastraHeaders }).responses(modelId);
    }

    switch (providerId) {
      case 'openai':
        return createOpenAIV7({ apiKey, baseURL, headers: mastraHeaders }).responses(modelId);
      case 'gemini':
      case 'google':
        return createGoogleGenerativeAI({ apiKey, baseURL, headers: mastraHeaders }).chat(modelId);
      case 'anthropic':
        return createAnthropic({ apiKey, baseURL, headers: mastraHeaders })(modelId);
      case 'mistral':
        return createMistral({ apiKey, baseURL, headers: mastraHeaders })(modelId);
      case 'groq':
        return createGroq({ apiKey, baseURL, headers: mastraHeaders })(modelId);
      case 'openrouter':
        return createOpenRouter({ apiKey, baseURL, headers: mastraHeaders })(
          modelId,
        ) as unknown as GatewayLanguageModel;
      case 'xai':
        return createXai({ apiKey, baseURL, headers: mastraHeaders }).responses(modelId);
      case 'deepseek':
        return createDeepSeek({ apiKey, baseURL, headers: mastraHeaders })(modelId);
      case 'perplexity': {
        const hasIntegrationHeader = Object.keys(mastraHeaders).some(key => key.toLowerCase() === 'x-pplx-integration');
        const perplexityHeaders = hasIntegrationHeader
          ? mastraHeaders
          : { 'X-Pplx-Integration': MASTRA_USER_AGENT, ...mastraHeaders };
        return createPerplexity({ apiKey, baseURL, headers: perplexityHeaders })(modelId);
      }
      case 'cerebras':
        return createCerebras({ apiKey, baseURL, headers: mastraHeaders })(modelId);
      case 'togetherai':
        return createTogetherAI({ apiKey, baseURL, headers: mastraHeaders })(modelId);
      case 'deepinfra':
        return createDeepInfra({ apiKey, baseURL, headers: mastraHeaders })(modelId);
      case 'vercel':
        return createGateway({ apiKey, baseURL, headers: mastraHeaders })(modelId);
      case 'moonshotai':
      case 'moonshotai-cn': {
        // moonshotai uses Anthropic-compatible API endpoint
        if (!baseURL) throw new Error(`No API URL found for ${providerId}/${modelId}`);
        return createAnthropic({ apiKey, baseURL, headers: mastraHeaders })(modelId);
      }
      default: {
        // Check if this provider uses a specific SDK package (e.g., kimi-for-coding uses @ai-sdk/anthropic).
        // A per-model override wins over the provider default.
        const config = this.providerConfigs[providerId];
        const npm = override?.npm ?? config?.npm;

        // Pattern match for any alibaba variant (alibaba, alibaba-cn, alibaba-coding-plan, etc.)
        if (providerId.includes('alibaba')) {
          if (!baseURL) throw new Error(`No API URL found for ${providerId}/${modelId}`);
          return createAlibaba({ apiKey, baseURL, headers: mastraHeaders })(modelId);
        }

        if (npm === '@ai-sdk/anthropic') {
          if (!baseURL) throw new Error(`No API URL found for ${providerId}/${modelId}`);
          return createAnthropic({ apiKey, baseURL, headers: mastraHeaders })(modelId);
        }

        if (npm === '@ai-sdk/openai') {
          if (!baseURL) throw new Error(`No API URL found for ${providerId}/${modelId}`);
          return createOpenAIV6({ apiKey, baseURL, headers: mastraHeaders }).chat(modelId);
        }

        if (npm === '@ai-sdk/google') {
          if (!baseURL) throw new Error(`No API URL found for ${providerId}/${modelId}`);
          return createGoogleGenerativeAI({ apiKey, baseURL, headers: mastraHeaders }).chat(modelId);
        }

        if (npm === '@ai-sdk/mistral') {
          if (!baseURL) throw new Error(`No API URL found for ${providerId}/${modelId}`);
          return createMistral({ apiKey, baseURL, headers: mastraHeaders })(modelId);
        }

        if (!baseURL) throw new Error(`No API URL found for ${providerId}/${modelId}`);
        return withGoogleThoughtSignatures(
          providerId,
          createOpenAICompatible({
            name: providerId,
            apiKey,
            baseURL,
            headers: mastraHeaders,
            supportsStructuredOutputs: true,
            // Kimi's coding endpoint only reports usage at the standard top level of a stream chunk when
            // asked; without stream_options.include_usage it nests usage inside choices[0], which the AI
            // SDK never reads, so every Kimi step's token counts came back undefined (r325).
            ...(providerId.startsWith('kimi-code-plan') ? { includeUsage: true } : {}),
          }).chatModel(modelId),
        );
      }
    }
  }
}

/**
 * `@ai-sdk/openai-compatible` 2.0.x stores a Gemini thought signature under the provider's own name
 * (`providerMetadata[providerId].thoughtSignature`) but only sends back `providerOptions.google`, so
 * replayed tool calls lose it and Gemini 3 rejects the next step (#33891). Upstream fixed this in 3.x
 * only; until then, mirror the signature under `google` before each call.
 */
function withGoogleThoughtSignatures<T extends { doGenerate: Function; doStream: Function }>(
  providerId: string,
  model: T,
): T {
  // The response may store it under the provider id or its camelCase form (`cloudflareAiGateway`).
  const keys = [providerId, providerId.replace(/[-_]([a-z0-9])/g, (_, c: string) => c.toUpperCase())];
  const mirror = (options: { prompt?: unknown }) => {
    if (!Array.isArray(options?.prompt)) return options;
    const prompt = options.prompt.map((message: { content?: unknown }) => {
      if (!Array.isArray(message.content)) return message;
      let changed = false;
      const content = message.content.map((part: { providerOptions?: Record<string, Record<string, unknown>> }) => {
        const signature = keys.map(key => part.providerOptions?.[key]?.thoughtSignature).find(v => v !== undefined);
        if (signature === undefined || part.providerOptions?.google?.thoughtSignature !== undefined) return part;
        changed = true;
        return {
          ...part,
          providerOptions: {
            ...part.providerOptions,
            google: { ...part.providerOptions?.google, thoughtSignature: signature },
          },
        };
      });
      return changed ? { ...message, content } : message;
    });
    return { ...options, prompt };
  };
  if (typeof model?.doGenerate !== 'function' || typeof model.doStream !== 'function') return model;
  const doGenerate = model.doGenerate.bind(model);
  const doStream = model.doStream.bind(model);
  model.doGenerate = ((options: { prompt?: unknown }) => doGenerate(mirror(options))) as T['doGenerate'];
  model.doStream = ((options: { prompt?: unknown }) => doStream(mirror(options))) as T['doStream'];
  return model;
}
