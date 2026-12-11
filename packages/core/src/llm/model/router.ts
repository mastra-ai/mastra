import { createHmac } from 'node:crypto';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible-v6';
import { createOpenAI } from '@ai-sdk/openai-v7';
import type { LanguageModelV2, LanguageModelV2CallOptions, LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import type { LanguageModelV3 } from '@ai-sdk/provider-v6';
import type { LanguageModelV4 } from '@ai-sdk/provider-v7';
import { attachModelStreamTransport } from '../../stream/types';
import type { StreamTransport } from '../../stream/types';
import { AISDKV5LanguageModel } from './aisdk/v5/model';
import { AISDKV6LanguageModel } from './aisdk/v6/model';
import { AISDKV7LanguageModel } from './aisdk/v7/model';
import { MASTRA_GATEWAY_STREAM_TRANSPORT } from './gateways/base.js';
import type {
  GatewayAuthResult,
  GatewayLanguageModel,
  GatewayLanguageModelWithStreamTransport,
  GatewayStreamTransportHandle,
  MastraModelGatewayInterface,
} from './gateways/base.js';
import { defaultGateways } from './gateways/defaults.js';
import { GatewayManager } from './gateways/index.js';
import { gatewayServesObservationalMemory } from './gateways/mastra.js';
import { ModelsDevGateway } from './gateways/models-dev.js';
import { applyOpencodeCallTimeSessionHeader, applyOpencodeSessionHeader } from './gateways/opencode-session-header.js';

import { createOpenAIWebSocketFetch } from './openai-websocket-fetch.js';
import type { OpenAIWebSocketFetch } from './openai-websocket-fetch.js';
import type { OpenAITransport, ProviderOptions, ResponsesWebSocketOptions } from './provider-options.js';
import type { ModelRouterModelId } from './provider-registry.js';
import { modelSupportsTemperature } from './provider-registry.js';
import type { MastraLanguageModelV2, OpenAICompatibleConfig } from './shared.types';

export { defaultGateways, gateways } from './gateways/defaults.js';

/**
 * Type guard to check if a model is a LanguageModelV4 (AI SDK v7)
 */
function isLanguageModelV4(model: GatewayLanguageModel): model is LanguageModelV4 {
  return model.specificationVersion === 'v4';
}

/**
 * Type guard to check if a model is a LanguageModelV3 (AI SDK v6)
 */
function isLanguageModelV3(model: GatewayLanguageModel): model is LanguageModelV3 {
  return model.specificationVersion === 'v3';
}

const OPENAI_WS_ALLOWLIST = new Set(['openai']);
const OPENAI_API_HOST = 'api.openai.com';
let cacheKeyHmacSecret: Buffer | undefined;

type GatewayModelCache = {
  modelInstances: Map<string, GatewayLanguageModel>;
  webSocketFetches: Map<string, OpenAIWebSocketFetch>;
  gatewayStreamTransports: Map<string, GatewayStreamTransportHandle>;
};

function createGatewayModelCache(): GatewayModelCache {
  return {
    modelInstances: new Map(),
    webSocketFetches: new Map(),
    gatewayStreamTransports: new Map(),
  };
}

function getOpenAITransport(
  providerOptions?: ProviderOptions,
  providerId?: string,
): {
  transport: OpenAITransport;
  websocket?: ResponsesWebSocketOptions;
} {
  const transportOptions = (providerId === 'azure-openai' ? providerOptions?.azure : providerOptions?.openai) as
    | {
        transport?: OpenAITransport;
        websocket?: ResponsesWebSocketOptions;
      }
    | undefined;

  return {
    transport: transportOptions?.transport ?? 'fetch',
    websocket: transportOptions?.websocket,
  };
}

function isOpenAIBaseUrl(baseURL?: string): boolean {
  if (!baseURL) return true;
  try {
    const hostname = new URL(baseURL).hostname;
    return hostname === OPENAI_API_HOST;
  } catch {
    return false;
  }
}

function stableHeaderKey(headers?: Record<string, string>): string {
  if (!headers) return '';
  const entries = Object.entries(headers);
  if (entries.length === 0) return '';
  return JSON.stringify(entries.sort(([a], [b]) => a.localeCompare(b)));
}

function mergeHeaders(
  baseHeaders?: Record<string, string>,
  authHeaders?: Record<string, string>,
): Record<string, string> | undefined {
  if (!baseHeaders && !authHeaders) return undefined;
  return { ...baseHeaders, ...authHeaders };
}

/**
 * Applies the OpenCode Go call-time session mapping to sanitized call options,
 * returning a shallow copy only when the headers actually change. The derived
 * session is only used on the options handed to the provider delegate - it is
 * never fed back into model resolution or the model cache key.
 */
function withOpencodeCallTimeSessionHeaders(
  providerId: string,
  modelHeaders: Record<string, string> | undefined,
  options: LanguageModelV2CallOptions,
): LanguageModelV2CallOptions {
  const headers = applyOpencodeCallTimeSessionHeader(providerId, modelHeaders, options.headers);
  return headers === options.headers ? options : { ...options, headers };
}

type StreamResult = Awaited<ReturnType<LanguageModelV2['doStream']>>;

export class ModelRouterLanguageModel implements MastraLanguageModelV2 {
  readonly specificationVersion = 'v2' as const;
  readonly defaultObjectGenerationMode = 'json' as const;
  readonly supportsStructuredOutputs = true;
  readonly supportsImageUrls = true;

  /**
   * Supported URL patterns by media type for the provider.
   * This is a lazy promise that resolves the underlying model's supportedUrls.
   * Models like Mistral define which URL patterns they support (e.g., application/pdf for https URLs).
   *
   * @see https://github.com/mastra-ai/mastra/issues/12152
   */
  readonly supportedUrls: PromiseLike<Record<string, RegExp[]>>;

  readonly modelId: string;
  readonly provider: string;
  readonly gatewayId: string;
  /** Full `provider/model` router ID, when the ID alone resolves this model's route. */
  id?: string;

  private config: OpenAICompatibleConfig & { routerId: string };
  private gateway: MastraModelGatewayInterface;
  private _supportedUrlsPromise: Promise<Record<string, RegExp[]>> | null = null;
  private readonly instanceGatewayCache = createGatewayModelCache();
  private readonly hasCustomGateways: boolean;
  #lastStreamTransport: StreamTransport | undefined;
  #manager: GatewayManager;

  constructor(config: ModelRouterModelId | OpenAICompatibleConfig, customGateways?: MastraModelGatewayInterface[]) {
    this.hasCustomGateways = Boolean(customGateways?.length);
    // Normalize config to always have an 'id' field for routing
    let normalizedConfig: {
      id: `${string}/${string}`;
      url?: string;
      apiKey?: string;
      headers?: Record<string, string>;
      api?: 'chat' | 'responses';
    };

    if (typeof config === 'string') {
      normalizedConfig = { id: config as `${string}/${string}` };
    } else if ('providerId' in config && 'modelId' in config) {
      // Convert providerId/modelId to id format
      normalizedConfig = {
        id: `${config.providerId}/${config.modelId}` as `${string}/${string}`,
        url: config.url,
        apiKey: config.apiKey,
        headers: config.headers,
        api: config.api,
      };
    } else {
      // config has 'id' field
      normalizedConfig = {
        id: config.id,
        url: config.url,
        apiKey: config.apiKey,
        headers: config.headers,
        api: config.api,
      };
    }

    const parsedConfig: {
      id: `${string}/${string}`;
      routerId: string;
      url?: string;
      apiKey?: string;
      headers?: Record<string, string>;
      api?: 'chat' | 'responses';
    } = {
      ...normalizedConfig,
      routerId: normalizedConfig.id,
    };

    // Resolve gateway once using the normalized ID. The manager deduplicates
    // the gateway chain (custom-before-default, first-wins) and centralises
    // gateway selection + id parsing in a single resolveModelId call.
    this.#manager = new GatewayManager([...(customGateways ?? []), ...defaultGateways]);
    const resolved = this.#manager.resolveModelId(normalizedConfig.id);
    this.gateway = resolved.gateway;
    this.gatewayId = resolved.gatewayId;
    this.provider = resolved.providerId || 'openai-compatible';

    if (resolved.providerId && resolved.modelId !== normalizedConfig.id) {
      parsedConfig.id = resolved.modelId as `${string}/${string}`;
    }

    this.modelId = parsedConfig.id;
    this.config = parsedConfig;
    // Only expose the ID when it alone can resolve the same route again: custom endpoints,
    // credentials, headers, and gateways are not carried by the ID.
    if (
      !this.hasCustomGateways &&
      !parsedConfig.url &&
      !parsedConfig.apiKey &&
      !parsedConfig.headers &&
      !parsedConfig.api
    ) {
      this.id = parsedConfig.routerId;
    }

    // Create a lazy PromiseLike for supportedUrls that resolves the underlying model's supportedUrls
    // This allows providers like Mistral to expose their native URL support (e.g., PDF URLs)
    // See: https://github.com/mastra-ai/mastra/issues/12152
    const self = this;
    this.supportedUrls = {
      then<TResult1 = Record<string, RegExp[]>, TResult2 = never>(
        onfulfilled?: ((value: Record<string, RegExp[]>) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
      ): PromiseLike<TResult1 | TResult2> {
        return self._resolveSupportedUrls().then(onfulfilled, onrejected);
      },
    };
  }

  /**
   * Lazily resolves the underlying model's supportedUrls.
   * This is cached to avoid multiple model resolutions.
   * @internal
   */
  private async _resolveSupportedUrls(): Promise<Record<string, RegExp[]>> {
    if (this._supportedUrlsPromise) {
      return this._supportedUrlsPromise;
    }

    const supportedUrlsPromise = this._fetchSupportedUrls().catch(error => {
      console.warn(
        `[ModelRouter] Failed to resolve supportedUrls for "${this.config.routerId}". Retrying on next access.`,
        error,
      );

      if (this._supportedUrlsPromise === supportedUrlsPromise) {
        this._supportedUrlsPromise = null;
      }

      return {};
    });
    this._supportedUrlsPromise = supportedUrlsPromise;
    return supportedUrlsPromise;
  }

  /**
   * Fetches supportedUrls from the underlying model.
   * @internal
   */
  private async _fetchSupportedUrls(): Promise<Record<string, RegExp[]>> {
    const resolved = this.#manager.resolveModelId(this.config.routerId);
    const auth = await this.resolveAuth(resolved.providerId, resolved.modelId);
    const model = await this.resolveLanguageModel({
      apiKey: auth.apiKey ?? '',
      auth,
      headers: mergeHeaders(this.config.headers, auth.headers),
      ...resolved,
    });

    // Get supportedUrls from the underlying model
    const modelSupportedUrls = model.supportedUrls;
    if (!modelSupportedUrls) {
      return {};
    }

    // Handle both Promise and plain object supportedUrls
    if (typeof (modelSupportedUrls as PromiseLike<unknown>).then === 'function') {
      const resolved = await (modelSupportedUrls as PromiseLike<Record<string, RegExp[]>>);
      return resolved ?? {};
    }

    return (modelSupportedUrls as Record<string, RegExp[]>) ?? {};
  }

  /**
   * Resolves the provider id of the model this router calls, e.g. `groq.chat` or `openai.responses`.
   * `provider` only names the gateway's provider (`groq`, `openai`), which doesn't tell a Chat
   * Completions endpoint from a Responses one. Returns `undefined` when the model can't be resolved
   * (e.g. a missing API key); the model call reports that error itself.
   */
  async resolveApiProviderId(): Promise<string | undefined> {
    try {
      const resolved = this.#manager.resolveModelId(this.config.routerId);
      const auth = await this.resolveAuth(resolved.providerId, resolved.modelId);
      const model = await this.resolveLanguageModel({
        apiKey: auth.apiKey ?? '',
        auth,
        headers: mergeHeaders(this.config.headers, auth.headers),
        trackStreamTransport: false,
        ...resolved,
      });
      return model.provider;
    } catch {
      return undefined;
    }
  }

  /**
   * Whether the Mastra gateway serves Observational Memory for this model's resolved credential.
   *
   * Gateway models do not all get memory from the gateway: only a Gateway project key routes
   * through the memory-aware gateway, while organization keys (`msk-gateway-…`, `mskv2_…`) are
   * served by a gateway without the memory API. Callers that would otherwise skip local memory
   * processing for gateway models (the Observational Memory processor) use this to tell the two
   * apart.
   *
   * Returns `false` for a model that isn't on the Mastra gateway. A credential that cannot be
   * resolved is thrown rather than reported as local memory: the model call resolves its
   * credential through this same path, so answering "local" when the lookup failed is how the
   * gateway and the local store both end up saving the same conversation. That includes a missing
   * credential (`MASTRA_GATEWAY_NO_API_KEY`, an unset environment variable) — the gateway may
   * serve memory as soon as the credential resolves, so the ownership check stops the run instead
   * of guessing.
   */
  async isGatewayMemoryManaged(): Promise<boolean> {
    if (this.gatewayId !== 'mastra') return false;
    const resolved = this.#manager.resolveModelId(this.config.routerId);
    const auth = await this.resolveAuth(resolved.providerId, resolved.modelId);
    return gatewayServesObservationalMemory(auth.apiKey);
  }

  /**
   * Whether this model calls its provider's own API: it is served by the built-in models.dev
   * gateway, with no custom `url`, `<PROVIDER>_BASE_URL` or per-model API override. A custom
   * gateway that reuses the `models.dev` id does not count.
   * @internal
   */
  _callsProviderDirectly(): boolean {
    return (
      !this.config.url &&
      this.gateway instanceof ModelsDevGateway &&
      !this.gateway._hasEndpointOverride(this.config.routerId)
    );
  }

  /**
   * The API key this model sends to its provider, so provider-side token counting can use the
   * same key. Returns undefined unless the model calls its provider's own API
   * ({@link _callsProviderDirectly}): any other key does not belong to that API. A key that
   * cannot be resolved also returns undefined.
   * @internal
   */
  async _resolveProviderApiKey(): Promise<string | undefined> {
    if (!this._callsProviderDirectly()) return undefined;
    try {
      const auth = await this.resolveAuth(this.provider, this.modelId);
      return auth.apiKey || undefined;
    } catch {
      return undefined;
    }
  }

  /** @internal */
  _getStreamTransport(): StreamTransport | undefined {
    return this.#lastStreamTransport;
  }

  /**
   * Custom serialization for tracing/observability spans.
   * Excludes `config` (holds apiKey, headers, url) and `gateway`
   * (may hold proxy credentials or cached tokens) so they cannot leak
   * into telemetry backends.
   */
  serializeForSpan(): {
    specificationVersion: 'v2';
    modelId: string;
    provider: string;
    gatewayId: string;
  } {
    return {
      specificationVersion: this.specificationVersion,
      modelId: this.modelId,
      provider: this.provider,
      gatewayId: this.gatewayId,
    };
  }

  private getGatewayCache(): GatewayModelCache {
    let cache = ModelRouterLanguageModel.gatewayCaches.get(this.gateway);

    if (!cache) {
      cache = createGatewayModelCache();
      ModelRouterLanguageModel.gatewayCaches.set(this.gateway, cache);
    }

    return cache;
  }

  private shouldUseInstanceGatewayCache(auth: GatewayAuthResult): boolean {
    return this.config.apiKey !== undefined || auth.source === 'explicit' || auth.source === 'gateway';
  }

  private setStreamTransportHandle({
    resolvedTransport,
    transport,
    responsesWebSocket,
  }: {
    resolvedTransport: OpenAITransport;
    transport?: GatewayStreamTransportHandle;
    responsesWebSocket?: ResponsesWebSocketOptions;
  }) {
    if (resolvedTransport !== 'websocket') {
      this.#lastStreamTransport = undefined;
      return;
    }

    if (!transport) {
      this.#lastStreamTransport = undefined;
      return;
    }

    this.#lastStreamTransport = {
      type: transport.type,
      close: transport.close,
      closeOnFinish: responsesWebSocket?.closeOnFinish ?? true,
    };
  }

  private async resolveAuth(_providerId: string, _modelId: string): Promise<GatewayAuthResult> {
    if (this.config.url) {
      return { apiKey: this.config.apiKey ?? '', headers: this.config.headers, source: 'explicit' };
    }

    const explicitHeaders = this.config.headers;

    // explicit apiKey takes precedence
    if (this.config.apiKey) {
      return { apiKey: this.config.apiKey, headers: explicitHeaders, source: 'explicit' };
    }

    // delegate gateway-chain resolution (resolveAuth → getApiKey) to the manager
    const gatewayAuth = await this.#manager.resolveAuth(this.config.routerId);

    // merge any per-instance explicit headers on top of gateway-resolved auth
    return explicitHeaders ? { ...gatewayAuth, headers: { ...explicitHeaders, ...gatewayAuth.headers } } : gatewayAuth;
  }

  private setStreamTransportFromCache({
    cache,
    resolvedTransport,
    key,
    responsesWebSocket,
  }: {
    cache: GatewayModelCache;
    resolvedTransport: OpenAITransport;
    key: string;
    responsesWebSocket?: ResponsesWebSocketOptions;
  }) {
    const wsFetch = cache.webSocketFetches.get(key);
    const gatewayTransport = cache.gatewayStreamTransports.get(key);
    const transport = wsFetch ? { type: 'openai-websocket' as const, close: () => wsFetch.close() } : gatewayTransport;

    this.setStreamTransportHandle({ resolvedTransport, transport, responsesWebSocket });
  }

  private stripUnsupportedSamplingParams(options: LanguageModelV2CallOptions): LanguageModelV2CallOptions {
    // Gateway routes qualify these controls against their actual upstream; direct-provider registry
    // assumptions must not silently remove them before gateway adapter selection or dispatch.
    if (this.gatewayId === 'mastra') return options;
    const supports = modelSupportsTemperature(this.config.routerId);
    if (supports !== false) return options;

    const { temperature, topP, topK, ...rest } = options;
    if (temperature === undefined && topP === undefined && topK === undefined) return options;
    return rest;
  }

  async doGenerate(options: LanguageModelV2CallOptions): Promise<StreamResult> {
    const resolved = this.#manager.resolveModelId(this.config.routerId);
    let auth: GatewayAuthResult;
    try {
      // If custom URL is provided, skip gateway API key resolution
      // The provider might not be in the registry (e.g., custom providers like ollama)
      auth = await this.resolveAuth(resolved.providerId, resolved.modelId);
    } catch (error) {
      // Return an error stream instead of throwing
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({
              type: 'error',
              error: error,
            } as LanguageModelV2StreamPart);
            controller.close();
          },
        }),
      };
    }

    const sanitizedOptions = this.stripUnsupportedSamplingParams(options);

    const modelHeaders = mergeHeaders(this.config.headers, auth.headers);
    const model = await this.resolveLanguageModel({
      apiKey: auth.apiKey ?? '',
      auth,
      headers: modelHeaders,
      callOptions: sanitizedOptions,
      ...resolved,
    });

    // OpenCode Go needs the session header on the request itself: Core memory sends
    // `x-thread-id` per call, so it is mapped here rather than only at model resolution.
    const requestOptions = withOpencodeCallTimeSessionHeaders(resolved.providerId, modelHeaders, sanitizedOptions);

    // Handle V2, V3, and V4 models
    if (isLanguageModelV4(model)) {
      const aiSDKV7Model = new AISDKV7LanguageModel(model);
      return aiSDKV7Model.doGenerate(requestOptions as any) as unknown as Promise<StreamResult>;
    }
    if (isLanguageModelV3(model)) {
      const aiSDKV6Model = new AISDKV6LanguageModel(model);
      return aiSDKV6Model.doGenerate(requestOptions as any) as unknown as Promise<StreamResult>;
    }
    const aiSDKV5Model = new AISDKV5LanguageModel(model);
    return aiSDKV5Model.doGenerate(requestOptions);
  }

  async doStream(options: LanguageModelV2CallOptions): Promise<StreamResult> {
    // Validate API key and return error stream if validation fails
    const resolved = this.#manager.resolveModelId(this.config.routerId);
    let auth: GatewayAuthResult;
    try {
      // If custom URL is provided, skip gateway API key resolution
      // The provider might not be in the registry (e.g., custom providers like ollama)
      auth = await this.resolveAuth(resolved.providerId, resolved.modelId);
    } catch (error) {
      // Return an error stream instead of throwing
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({
              type: 'error',
              error: error,
            } as LanguageModelV2StreamPart);
            controller.close();
          },
        }),
      };
    }

    const sanitizedOptions = this.stripUnsupportedSamplingParams(options);

    const { transport, websocket } = getOpenAITransport(
      sanitizedOptions.providerOptions as ProviderOptions | undefined,
      resolved.providerId,
    );
    const requestedTransport: OpenAITransport = transport === 'auto' ? 'websocket' : transport;
    const allowWebSocket =
      requestedTransport === 'websocket' &&
      !this.config.url &&
      ((this.gatewayId === 'models.dev' && OPENAI_WS_ALLOWLIST.has(this.provider)) ||
        this.gatewayId === 'azure-openai');
    const resolvedTransport: OpenAITransport = allowWebSocket ? 'websocket' : 'fetch';

    const modelHeaders = mergeHeaders(this.config.headers, auth.headers);
    const model = await this.resolveLanguageModel({
      apiKey: auth.apiKey ?? '',
      auth,
      headers: modelHeaders,
      transport: resolvedTransport,
      responsesWebSocket: websocket,
      callOptions: sanitizedOptions,
      ...resolved,
    });

    // OpenCode Go needs the session header on the request itself: Core memory sends
    // `x-thread-id` per call, so it is mapped here rather than only at model resolution.
    const requestOptions = withOpencodeCallTimeSessionHeaders(resolved.providerId, modelHeaders, sanitizedOptions);

    // Handle V2, V3, and V4 models
    const streamTransport = this.#lastStreamTransport;
    if (isLanguageModelV4(model)) {
      const aiSDKV7Model = new AISDKV7LanguageModel(model);
      // Cast V4 stream result to V2 format - the stream contents are compatible at runtime
      const streamResult = (await aiSDKV7Model.doStream(requestOptions as any)) as unknown as StreamResult;
      attachModelStreamTransport(streamResult, streamTransport);
      return streamResult;
    }
    if (isLanguageModelV3(model)) {
      const aiSDKV6Model = new AISDKV6LanguageModel(model);
      // Cast V3 stream result to V2 format - the stream contents are compatible at runtime
      const streamResult = (await aiSDKV6Model.doStream(requestOptions as any)) as unknown as StreamResult;
      attachModelStreamTransport(streamResult, streamTransport);
      return streamResult;
    }
    const aiSDKV5Model = new AISDKV5LanguageModel(model);
    const streamResult = await aiSDKV5Model.doStream(requestOptions);
    attachModelStreamTransport(streamResult, streamTransport);
    return streamResult;
  }

  static computeModelCacheKey({
    gatewayId,
    modelId,
    providerId,
    url,
    apiKey,
    headersKey,
    resolvedTransport,
    websocketKey,
    authScopeKey,
    api,
    selectionKey,
  }: {
    gatewayId: string;
    modelId: string;
    providerId: string;
    url: string;
    apiKey: string;
    headersKey: string;
    resolvedTransport: OpenAITransport;
    websocketKey: string;
    authScopeKey: string;
    api: 'chat' | 'responses';
    selectionKey?: string;
  }): string {
    cacheKeyHmacSecret ??= Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32)));
    return createHmac('sha256', cacheKeyHmacSecret)
      .update(
        JSON.stringify([
          gatewayId,
          modelId,
          providerId,
          url,
          apiKey,
          headersKey,
          resolvedTransport,
          websocketKey,
          authScopeKey,
          api,
          ...(selectionKey ? [selectionKey] : []),
        ]),
      )
      .digest('hex');
  }

  private async resolveLanguageModel({
    modelId,
    providerId,
    apiKey,
    auth,
    headers,
    transport,
    responsesWebSocket,
    trackStreamTransport = true,
    callOptions,
  }: {
    modelId: string;
    providerId: string;
    apiKey: string;
    auth: GatewayAuthResult;
    headers?: Record<string, string>;
    transport?: OpenAITransport;
    responsesWebSocket?: ResponsesWebSocketOptions;
    /** Set false to resolve without replacing the transport handle the next stream reads. */
    trackStreamTransport?: boolean;
    callOptions?: LanguageModelV2CallOptions;
  }): Promise<GatewayLanguageModel> {
    const resolvedTransport: OpenAITransport = transport ?? 'fetch';
    const websocketKey =
      resolvedTransport === 'websocket'
        ? `${responsesWebSocket?.url ?? ''}:${stableHeaderKey(responsesWebSocket?.headers)}`
        : '';
    const useInstanceCache = this.shouldUseInstanceGatewayCache(auth);
    const cache = useInstanceCache ? this.instanceGatewayCache : this.getGatewayCache();
    // oxlint-disable-next-line typescript/no-unnecessary-template-expression -- Preserve string coercion at the model-cache key boundary.
    const authScopeKey = useInstanceCache ? `${auth.source ?? ''}` : '';
    const selection =
      !this.config.url && this.gateway.selectLanguageModel
        ? await this.gateway.selectLanguageModel(
            {
              modelId,
              providerId,
              apiKey,
              headers,
              transport: resolvedTransport,
              responsesWebSocket,
              ...(this.config.api ? { api: this.config.api } : {}),
            },
            callOptions,
          )
        : undefined;
    // These models must not outlive the environment-derived endpoint they were built for.
    const gatewayUrl =
      !this.config.url &&
      (providerId === 'cloudflare-ai-gateway' || providerId === 'cohere') &&
      this.gateway instanceof ModelsDevGateway
        ? this.gateway.buildUrl(`${providerId}/${modelId}`)
        : undefined;
    const key = ModelRouterLanguageModel.computeModelCacheKey({
      gatewayId: this.gatewayId,
      modelId,
      providerId,
      url: gatewayUrl ? `gateway:${gatewayUrl}` : this.config.url || '',
      apiKey,
      headersKey: stableHeaderKey(headers),
      resolvedTransport,
      websocketKey,
      authScopeKey,
      api: this.config.api || 'chat',
      selectionKey: selection?.cacheKey,
    });
    if (cache.modelInstances.has(key)) {
      if (trackStreamTransport) this.setStreamTransportFromCache({ cache, resolvedTransport, key, responsesWebSocket });
      return cache.modelInstances.get(key)!;
    }

    // OpenCode Go requires an `x-opencode-session` header on inference requests.
    // Resolved after the cache lookup so the cache key still reflects the caller's
    // headers, and a cached model keeps one session header across repeated resolutions.
    const requestHeaders = applyOpencodeSessionHeader(providerId, headers);

    // If custom URL is provided, use it directly.
    if (this.config.url) {
      // The openai-compatible provider only exposes Chat Completions. To reach the
      // OpenAI Responses API on a custom endpoint, use the openai provider's responses().
      const modelInstance =
        this.config.api === 'responses'
          ? createOpenAI({
              apiKey,
              baseURL: this.config.url,
              headers: requestHeaders,
            }).responses(modelId)
          : createOpenAICompatible({
              name: providerId,
              apiKey,
              baseURL: this.config.url,
              headers: requestHeaders,
              supportsStructuredOutputs: true,
            }).chatModel(modelId);
      cache.modelInstances.set(key, modelInstance);
      if (trackStreamTransport) this.setStreamTransportHandle({ resolvedTransport, responsesWebSocket });
      return modelInstance;
    }

    if (resolvedTransport === 'websocket' && providerId === 'openai' && this.gatewayId === 'models.dev') {
      const baseURL = await this.gateway.buildUrl(this.config.routerId, process.env as Record<string, string>);

      if (isOpenAIBaseUrl(baseURL)) {
        const { modelInstance, wsFetch } = this.resolveOpenAIWebSocketModel({
          modelId,
          apiKey,
          baseURL,
          headers,
          responsesWebSocket,
        });
        cache.modelInstances.set(key, modelInstance);
        cache.webSocketFetches.set(key, wsFetch);
        this.setStreamTransportFromCache({ cache, resolvedTransport, key, responsesWebSocket });
        return modelInstance;
      }
    }

    const modelRequest = {
      modelId,
      providerId,
      apiKey,
      headers: requestHeaders,
      transport: resolvedTransport,
      responsesWebSocket,
      ...(this.config.api ? { api: this.config.api } : {}),
    };
    const modelInstance = await (selection
      ? selection.resolve(modelRequest)
      : this.gateway.resolveLanguageModel(modelRequest));
    const gatewayTransport = readGatewayStreamTransport(modelInstance);
    cache.modelInstances.set(key, modelInstance);
    if (gatewayTransport) {
      cache.gatewayStreamTransports.set(key, gatewayTransport);
    }
    if (trackStreamTransport) {
      this.setStreamTransportHandle({ resolvedTransport, transport: gatewayTransport, responsesWebSocket });
    }
    return modelInstance;
  }

  private resolveOpenAIWebSocketModel({
    modelId,
    apiKey,
    baseURL,
    headers,
    responsesWebSocket,
  }: {
    modelId: string;
    apiKey: string;
    baseURL?: string;
    headers?: Record<string, string>;
    responsesWebSocket?: ResponsesWebSocketOptions;
  }): { modelInstance: GatewayLanguageModel; wsFetch: OpenAIWebSocketFetch } {
    const wsFetch = createOpenAIWebSocketFetch({
      url: responsesWebSocket?.url,
      headers: responsesWebSocket?.headers,
    });

    const modelInstance = createOpenAI({
      apiKey,
      baseURL,
      headers,
      fetch: wsFetch,
    }).responses(modelId);
    return { modelInstance, wsFetch };
  }
  private static _clearCachesForTests() {
    ModelRouterLanguageModel.gatewayCaches = new WeakMap();
  }

  private static gatewayCaches = new WeakMap<MastraModelGatewayInterface, GatewayModelCache>();
}

function readGatewayStreamTransport(model: GatewayLanguageModel): GatewayStreamTransportHandle | undefined {
  return (model as GatewayLanguageModelWithStreamTransport)[MASTRA_GATEWAY_STREAM_TRANSPORT];
}

/**
 * Returns the provider id of the API a model sends requests to, e.g. `openai.chat` or
 * `anthropic.messages`. Router models resolve the model they will call; other models report
 * their own `provider`.
 */
export async function resolveApiProviderId(model: unknown): Promise<string | undefined> {
  if (model instanceof ModelRouterLanguageModel) return model.resolveApiProviderId();
  const provider = (model as { provider?: unknown } | null | undefined)?.provider;
  return typeof provider === 'string' && provider.length > 0 ? provider : undefined;
}
