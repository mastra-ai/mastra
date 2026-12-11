import { createHash } from 'node:crypto';
import { createAnthropic } from '@ai-sdk/anthropic-v6';
import type { LanguageModelV2CallOptions } from '@ai-sdk/provider-v5';
import { z } from 'zod/v4';
import { MastraError } from '../../../error/index.js';
import { isDefaultGatewayWebSearchTool } from '../mastra-gateway-provider-tools.js';
import { PROVIDER_REGISTRY } from '../provider-registry.js';
import { MastraModelGateway } from './base.js';
import type { ProviderConfig, GatewayLanguageModel, GatewayModelRequest, GatewayModelSelection } from './base.js';
import { GATEWAY_AUTH_HEADER, MASTRA_USER_AGENT } from './constants.js';
import { createGatewayAdapterModel, gatewaySdkRegistered } from './mastra-model.js';
import type { GatewayApi, GatewaySelection, GatewaySdkConfig } from './mastra-model.js';
import { createNativeGatewayModel } from './mastra-native-adapter.js';
import { chatGatewaySelection, nativeGatewaySelection } from './mastra-native-model.js';
import { CATALOG_REFRESH_MS, CATALOG_RETRY_MS, RefreshingCache } from './refreshing-cache.js';

function compatibilityError(model: string, reason: string): MastraError {
  return new MastraError({
    id: 'MASTRA_GATEWAY_INCOMPATIBLE_PROTOCOL',
    domain: 'LLM',
    category: 'USER',
    text: `${model}: ${reason}`,
  });
}

export interface MastraGatewayConfig {
  apiKey?: string;
  baseUrl?: string;
  customFetch?: typeof globalThis.fetch;
}

/**
 * Builds the headers for the OAuth gateway paths. The gateway credential lives in a reserved
 * internal header, so caller-provided headers must not be able to replace it — including via a
 * differently-cased spelling, since HTTP header names are case-insensitive.
 */
function withGatewayAuthHeader(apiKey: string, headers?: Record<string, string>): Record<string, string> {
  const reserved = GATEWAY_AUTH_HEADER.toLowerCase();
  const result: Record<string, string> = { 'User-Agent': MASTRA_USER_AGENT };
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() === reserved) continue;
    result[key] = value;
  }
  result[GATEWAY_AUTH_HEADER] = `Bearer ${apiKey}`;
  return result;
}

/**
 * Whether the Gateway serves Observational Memory for a given API key.
 *
 * Gateway keys come in two shapes with different memory behaviour:
 * - project keys (`msk_…`) are served with server-side Observational Memory;
 * - organization keys (`msk-gateway-…`, `mskv2_…`) are served by a gateway without
 *   the memory API, so memory has to stay local.
 *
 * Anything unrecognised (including a missing key) reports `false`: memory is never
 * assumed to be handled remotely unless the key says so.
 */
export function gatewayServesObservationalMemory(apiKey: string | undefined): boolean {
  if (typeof apiKey !== 'string' || apiKey.length === 0) return false;
  if (apiKey.startsWith('msk-gateway-') || apiKey.startsWith('mskv2_')) return false;
  return apiKey.startsWith('msk_');
}

/** The Gateway answered `/v1/models` with an error status. */
class GatewayCatalogError extends Error {
  constructor(readonly status: number) {
    super(`Gateway model catalog unavailable (${status})`);
  }
}

/**
 * Each Gateway URL and key's model IDs and supported endpoints. The Gateway's full catalog is ~3 MB, so it is shared by
 * every MastraGateway instance: a host that builds one per request (one per agent key) still
 * downloads it at most once per refresh, and answers from the last good list meanwhile.
 * Keyed by a hash of the key so the map holds no copy of it.
 */
function createModelCatalogCache() {
  return new RefreshingCache<string, { id: string; endpoints: string[] }[]>({
    refreshAfterMs: CATALOG_REFRESH_MS,
    retryAfterMs: CATALOG_RETRY_MS,
    // Retain compact endpoint metadata rather than the full priced catalog.
    maxEntries: 500,
    // A revoked or downgraded key must stop listing models it can no longer call.
    discardsValue: error => error instanceof GatewayCatalogError && (error.status === 401 || error.status === 403),
  });
}

export const gatewayChatModelCatalogs = createModelCatalogCache();

/** The gateway's `GET /v1/credits` answer. */
const creditsResponseSchema = z.object({
  out_of_credits: z.boolean(),
  remaining_usd: z.number().nullish(),
  byok: z.boolean().optional(),
  top_up_url: z.url({ protocol: /^https?$/ }).optional(),
});

/** Whether the gateway's credits block this key's requests, as the gateway reports at `GET /v1/credits`. */
export interface MastraGatewayCredits {
  /** Requests fail until credits are added: none left, and no provider keys of the organization's own (BYOK) to route through. */
  outOfCredits: boolean;
  /** Dollars left after outstanding holds; null when unlimited or unknown. */
  remainingUsd: number | null;
  /** Some of the key's requests run on the organization's own provider keys, which skip the credit check. */
  byok: boolean;
  /** The dashboard's add-credits page for the key's organization; undefined from a gateway that doesn't send it. */
  topUpUrl?: string;
}

export class MastraGateway extends MastraModelGateway {
  readonly id = 'mastra';
  readonly name = 'Gateway';
  private readonly requestCatalogs = createModelCatalogCache();

  constructor(private config?: MastraGatewayConfig) {
    super();
  }

  private getBaseUrl(): string {
    const raw = this.config?.baseUrl ?? process.env['MASTRA_GATEWAY_URL'] ?? 'https://gateway-api.mastra.ai';
    // Trim trailing slashes with a loop; the equivalent /\/+$/ regex is quadratic on long runs of '/'.
    let end = raw.length;
    while (end > 0 && raw[end - 1] === '/') end--;
    return raw.slice(0, end).replace(/\/v1$/, '');
  }

  override shouldEnable(): boolean {
    return !!(this.config?.apiKey ?? process.env['MASTRA_GATEWAY_API_KEY']);
  }

  /**
   * Gateway v2 deployments are signaled by MASTRA_GATEWAY_VERSION=v2 (set by the platform)
   * or by a v2 (organization) API key prefix, which predates the env var signal.
   * Keep in sync with isGatewayV2 in @mastra/server's gateway-memory-client.
   * Public so the server can ask a registered gateway instance for its
   * effective v2 state (the instance may carry a v2 key via config.apiKey
   * that env-only checks cannot see).
   */
  isV2(): boolean {
    if (process.env['MASTRA_GATEWAY_VERSION'] === 'v2') return true;
    const key = this.config?.apiKey ?? process.env['MASTRA_GATEWAY_API_KEY'];
    return !!key && (key.startsWith('msk-gateway-') || key.startsWith('mskv2_'));
  }

  async fetchProviders(): Promise<Record<string, ProviderConfig>> {
    const isV2 = this.isV2();
    const openrouterConfig = PROVIDER_REGISTRY['openrouter'];
    let models = openrouterConfig?.models ?? [];
    if (isV2) {
      const apiKey = await this.getApiKey();
      const baseUrl = this.getBaseUrl();
      // A custom transport (OAuth, proxies) can answer differently for the same URL and key, so it is not shared.
      const catalog = this.config?.customFetch
        ? await this.downloadModels(baseUrl, apiKey)
        : await gatewayChatModelCatalogs.get(this.catalogKey(baseUrl, apiKey), () =>
            this.downloadModels(baseUrl, apiKey),
          );
      models = catalog
        .filter(
          item =>
            item.endpoints.includes('chat') ||
            item.endpoints.includes(nativeGatewaySelection(item.id.split('/')[0]!).api),
        )
        .map(item => item.id);
    }

    const providers = {
      mastra: {
        apiKeyEnvVar: 'MASTRA_GATEWAY_API_KEY',
        apiKeyHeader: 'Authorization',
        name: 'Gateway',
        gateway: 'mastra',
        models: [...models],
        // Static release dates describe the bundled registry, not the live v2 catalog.
        modelReleaseDates: isV2 ? undefined : openrouterConfig?.modelReleaseDates,
        docUrl: 'https://mastra.ai/docs/gateway',
      },
    };

    return providers;
  }

  /** Download this gateway's model list again on the next call, serving the current one meanwhile. */
  invalidateModelCatalog(): void {
    this.requestCatalogs.invalidate();
    const key = this.sharedCatalogKey();
    if (key) gatewayChatModelCatalogs.invalidate(key);
  }

  /**
   * Changes when a new model list is stored for this gateway's URL and key, and only then, so callers
   * that derive from {@link fetchProviders} can tell when to rebuild.
   */
  modelCatalogVersion(): number {
    const key = this.sharedCatalogKey();
    return key ? gatewayChatModelCatalogs.versionOf(key) : 0;
  }

  /** The shared cache key, or undefined when this gateway has no key or downloads through its own transport. */
  private sharedCatalogKey(): string | undefined {
    const apiKey = this.config?.apiKey ?? process.env['MASTRA_GATEWAY_API_KEY'];
    if (!apiKey || this.config?.customFetch) return undefined;
    return this.catalogKey(this.getBaseUrl(), apiKey);
  }

  private catalogKey(baseUrl: string, apiKey: string): string {
    return `${baseUrl}\n${createHash('sha256').update(apiKey).digest('hex')}`;
  }

  private async downloadModels(
    baseUrl: string,
    apiKey: string,
    headers?: Record<string, string>,
  ): Promise<{ id: string; endpoints: string[] }[]> {
    const response = await (this.config?.customFetch ?? fetch)(`${baseUrl}/v1/models`, {
      headers: this.config?.customFetch
        ? withGatewayAuthHeader(apiKey, headers)
        : { ...headers, Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new GatewayCatalogError(response.status);
    const body: unknown = await response.json();
    if (!body || typeof body !== 'object' || !('data' in body) || !Array.isArray(body.data)) {
      throw new Error('Gateway model catalog has an invalid response');
    }
    return body.data
      .filter(
        (item): item is { id: string; endpoints: string[] } =>
          !!item && typeof item === 'object' && typeof item.id === 'string' && Array.isArray(item.endpoints),
      )
      .map(item => ({ id: item.id, endpoints: item.endpoints.filter(endpoint => typeof endpoint === 'string') }));
  }

  private async selectModel({
    modelId,
    providerId,
    apiKey,
    headers,
    api,
    options,
    baseUrl = this.getBaseUrl(),
  }: {
    modelId: string;
    providerId: string;
    apiKey: string;
    headers?: Record<string, string>;
    api?: GatewayApi;
    options?: LanguageModelV2CallOptions;
    baseUrl?: string;
  }): Promise<GatewaySelection> {
    const native = api ? this.selectionForApi(providerId, api) : nativeGatewaySelection(providerId);
    const fullModelId = `${providerId}/${modelId}`;
    if (!this.isV2() && !apiKey.startsWith('mskv2_') && !apiKey.startsWith('msk-gateway-')) {
      return api
        ? this.selectionForApi(providerId, api)
        : this.config?.customFetch && providerId === 'anthropic'
          ? { api: 'messages', sdk: 'anthropic' }
          : { api: 'chat', sdk: 'openrouter' };
    }
    const lab = providerId.replace(/^~/, '');
    const namespace = native.sdk === 'openrouter' ? lab : native.sdk;
    const optionSets = [
      options?.providerOptions,
      ...(options?.tools ?? []).map(tool => (tool.type === 'function' ? tool.providerOptions : undefined)),
      ...(options?.prompt ?? []).flatMap(message => [
        message.providerOptions,
        ...(Array.isArray(message.content) ? message.content.map(part => part.providerOptions) : []),
      ]),
    ];
    const hasOptions = (key: string) => optionSets.some(set => Object.keys(set?.[key] ?? {}).length > 0);
    const unsupportedNamespace = optionSets
      .flatMap(set => Object.entries(set ?? {}))
      .find(([key, value]) => {
        const keys = Object.keys(value ?? {});
        if (!keys.length || key === 'mastra' || key === 'mastraGateway' || key === 'openrouter') return false;
        if (key === 'anthropic' && keys.every(field => field === 'cacheControl')) return false;
        return key !== namespace || native.sdk === 'openrouter';
      });
    if (unsupportedNamespace)
      throw compatibilityError(
        fullModelId,
        `No compatible native gateway adapter for providerOptions.${unsupportedNamespace[0]}.`,
      );
    const providerTools = options?.tools?.flatMap(tool => (tool.type === 'provider-defined' ? [tool] : [])) ?? [];
    const needsGateway =
      hasOptions('openrouter') ||
      hasOptions('mastraGateway') ||
      (native.api === 'generateContent' && providerTools.some(isDefaultGatewayWebSearchTool)) ||
      providerTools.some(tool => tool.id.startsWith('openrouter.') && !isDefaultGatewayWebSearchTool(tool));
    const needsNative =
      Object.keys(options?.providerOptions?.[namespace] ?? {}).length > 0 ||
      optionSets
        .slice(1)
        .some(set =>
          Object.keys(set?.[namespace] ?? {}).some(key => namespace !== 'anthropic' || key !== 'cacheControl'),
        ) ||
      providerTools.some(tool => tool.id.startsWith(`${namespace}.`) && !isDefaultGatewayWebSearchTool(tool));
    if (needsGateway && needsNative)
      throw compatibilityError(
        fullModelId,
        'The request mixes native and gateway-owned options or history. Keep one protocol throughout a conversation.',
      );
    let selected = needsGateway
      ? { api: 'chat' as const, sdk: 'openrouter' as const }
      : api
        ? this.selectionForApi(providerId, api)
        : native;
    const needsPortableChat =
      selected.api === 'responses'
        ? options?.topK !== undefined || options?.seed !== undefined || !!options?.stopSequences?.length
        : selected.api === 'messages' &&
          (options?.frequencyPenalty !== undefined ||
            options?.presencePenalty !== undefined ||
            options?.seed !== undefined);
    if (needsPortableChat) {
      if (api && api !== 'chat')
        throw compatibilityError(fullModelId, 'The selected API cannot represent these sampling controls. Use Chat.');
      selected = chatGatewaySelection(providerId);
    }
    if (api && needsGateway && api !== 'chat')
      throw compatibilityError(fullModelId, 'Gateway-owned and OpenRouter options or history require Chat.');
    if (needsNative && selected.sdk === 'openrouter')
      throw compatibilityError(fullModelId, `The gateway does not expose a compatible native ${namespace} protocol.`);
    const requiresResponses = optionSets.some(set =>
      ['openai', 'xai'].some(key =>
        ['previousResponseId', 'conversation', 'itemId', 'reasoningEncryptedContent'].some(
          field => set?.[key]?.[field] != null,
        ),
      ),
    );
    const compatibleSelection = (selection: GatewaySelection): GatewaySelection => {
      if (requiresResponses && selection.api !== 'responses')
        throw compatibilityError(
          fullModelId,
          'Responses-only options or opaque history cannot be replayed through Chat.',
        );
      return selection;
    };
    // Existing OpenRouter calls do not acquire a new catalog dependency. The gateway still
    // qualifies the actual Chat request before dispatching a supplier.
    if (selected.sdk === 'openrouter') return compatibleSelection(selected);
    const cache =
      this.config?.customFetch || Object.keys(headers ?? {}).length ? this.requestCatalogs : gatewayChatModelCatalogs;
    const headerKey = createHash('sha256')
      .update(JSON.stringify([...new Headers(headers).entries()].sort()))
      .digest('hex');
    const key = `${this.catalogKey(baseUrl, apiKey)}${Object.keys(headers ?? {}).length ? `\n${headerKey}` : ''}`;
    let catalog;
    try {
      catalog = await cache.get(key, () => this.downloadModels(baseUrl, apiKey, headers));
    } catch (error) {
      // Discovery is optional for ordinary calls: Chat still qualifies the request server-side.
      // Explicit protocols and native state cannot be safely downgraded.
      if (!api && !needsNative && !requiresResponses) return { api: 'chat', sdk: 'openrouter' };
      throw error;
    }
    const model = catalog.find(item => item.id === fullModelId);
    if (model?.endpoints.includes(selected.api)) return compatibleSelection(selected);
    if (!api && model?.endpoints.includes('chat')) {
      const chat = needsGateway
        ? { api: 'chat' as const, sdk: 'openrouter' as const }
        : chatGatewaySelection(providerId);
      if (!needsNative || chat.sdk !== 'openrouter') return compatibleSelection(chat);
    }
    throw compatibilityError(
      fullModelId,
      `The gateway catalog does not advertise a compatible ${selected.api} endpoint for this model.`,
    );
  }

  private selectionForApi(providerId: string, api: GatewayApi): GatewaySelection {
    const selection: GatewaySelection =
      api === 'generateContent'
        ? { api, sdk: 'google' }
        : api === 'chat'
          ? chatGatewaySelection(providerId)
          : api === 'messages'
            ? { api, sdk: 'anthropic' }
            : { api, sdk: nativeGatewaySelection(providerId).sdk === 'xai' ? 'xai' : 'openai' };
    return gatewaySdkRegistered(selection.sdk) ? selection : { api: 'chat', sdk: 'openrouter' };
  }

  /**
   * The key's credits, read from the gateway, which decides when they block requests. Undefined without a v2 key,
   * or when the gateway doesn't answer: callers then show no credits state rather than guess.
   */
  async fetchCredits(): Promise<MastraGatewayCredits | undefined> {
    const apiKey = this.config?.apiKey ?? process.env['MASTRA_GATEWAY_API_KEY'];
    if (!apiKey || !this.isV2()) return undefined;
    try {
      const response = await (this.config?.customFetch ?? fetch)(`${this.getBaseUrl()}/v1/credits`, {
        headers: this.config?.customFetch ? withGatewayAuthHeader(apiKey) : { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) return undefined;
      const parsed = creditsResponseSchema.safeParse(await response.json());
      if (!parsed.success) return undefined;
      const { out_of_credits, remaining_usd, byok, top_up_url } = parsed.data;
      return {
        outOfCredits: out_of_credits,
        remainingUsd: remaining_usd ?? null,
        byok: byok ?? false,
        topUpUrl: top_up_url,
      };
    } catch {
      return undefined;
    }
  }

  async buildUrl(_modelId: string): Promise<string> {
    return `${this.getBaseUrl()}/v1`;
  }

  async getApiKey(): Promise<string> {
    const apiKey = this.config?.apiKey ?? process.env['MASTRA_GATEWAY_API_KEY'];
    if (!apiKey) {
      throw new MastraError({
        id: 'MASTRA_GATEWAY_NO_API_KEY',
        domain: 'LLM',
        category: 'UNKNOWN',
        text: 'Missing MASTRA_GATEWAY_API_KEY environment variable',
      });
    }
    return apiKey;
  }

  private sdkConfig(request: GatewayModelRequest, baseUrl = this.getBaseUrl()): GatewaySdkConfig {
    const { apiKey, headers } = request;
    const customFetch = this.config?.customFetch;
    return {
      apiKey: customFetch ? 'oauth-gateway-placeholder' : apiKey,
      baseURL: `${baseUrl}/v1`,
      headers: customFetch ? withGatewayAuthHeader(apiKey, headers) : { 'User-Agent': MASTRA_USER_AGENT, ...headers },
      fetch: customFetch
        ? (url, init) =>
            customFetch(url, {
              ...init,
              headers: withGatewayAuthHeader(apiKey, Object.fromEntries(new Headers(init?.headers))),
            })
        : fetch,
    };
  }

  private legacyModel(
    request: GatewayModelRequest,
    anthropicOAuth = true,
    baseUrl = this.getBaseUrl(),
  ): GatewayLanguageModel {
    const { providerId, modelId } = request;
    const config = this.sdkConfig(request, baseUrl);
    if (anthropicOAuth && this.config?.customFetch && providerId === 'anthropic')
      return createAnthropic(config)(modelId);
    return createGatewayAdapterModel({ api: 'chat', sdk: 'openrouter' }, config, `${providerId}/${modelId}`);
  }

  async selectLanguageModel(
    request: GatewayModelRequest,
    options?: LanguageModelV2CallOptions,
  ): Promise<GatewayModelSelection> {
    const baseUrl = this.getBaseUrl();
    // Existing subclasses can supply their own model without implementing the new selection hook.
    if (
      this.resolveLanguageModel !== MastraGateway.prototype.resolveLanguageModel &&
      this.selectLanguageModel === MastraGateway.prototype.selectLanguageModel
    ) {
      return { cacheKey: `${baseUrl}:custom-resolver`, resolve: resolved => this.resolveLanguageModel(resolved) };
    }
    const v2 = this.isV2() || request.apiKey.startsWith('mskv2_') || request.apiKey.startsWith('msk-gateway-');
    const anthropicOAuth = !!this.config?.customFetch && request.providerId === 'anthropic' && !request.api;
    if (!v2 || anthropicOAuth)
      return { cacheKey: `${baseUrl}:legacy`, resolve: resolved => this.legacyModel(resolved, true, baseUrl) };
    const selection = await this.selectModel({ ...request, options, baseUrl });
    return {
      cacheKey: `${baseUrl}:${selection.sdk}:${selection.api}`,
      resolve: resolved =>
        selection.sdk === 'openrouter'
          ? this.legacyModel(resolved, false, baseUrl)
          : createNativeGatewayModel(
              selection,
              this.sdkConfig(resolved, baseUrl),
              `${resolved.providerId}/${resolved.modelId}`,
            ),
    };
  }

  resolveLanguageModel(request: GatewayModelRequest): GatewayLanguageModel {
    return this.legacyModel(request);
  }
}
