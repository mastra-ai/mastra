import { createHash } from 'node:crypto';
import { createAnthropic } from '@ai-sdk/anthropic-v6';
import { createOpenRouter } from '@openrouter/ai-sdk-provider-v6';
import { MastraError } from '../../../error/index.js';
import { markMastraGatewayChatModel, prepareToolsForMastraGateway } from '../mastra-gateway-provider-tools.js';
import { PROVIDER_REGISTRY } from '../provider-registry.js';
import { MastraModelGateway } from './base.js';
import type { ProviderConfig, GatewayLanguageModel } from './base.js';
import { GATEWAY_AUTH_HEADER, MASTRA_USER_AGENT } from './constants.js';
import { CATALOG_REFRESH_MS, CATALOG_RETRY_MS, RefreshingCache } from './refreshing-cache.js';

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

type GatewayCallOptions = Parameters<ReturnType<ReturnType<typeof createOpenRouter>['chat']>['doStream']>[0];
type ReasoningEffort = 'low' | 'medium' | 'high';
type GatewayReasoning = { effort: ReasoningEffort } | { max_tokens: number };

const REASONING_EFFORTS = new Set<unknown>(['low', 'medium', 'high']);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}

/** Reads a reasoning setting from one provider's standard options, e.g. `openai.reasoningEffort`. */
function reasoningFrom(provider: string, options: Record<string, unknown> | undefined): GatewayReasoning | undefined {
  if (!options) return undefined;
  if (provider === 'openai') {
    const effort = options.reasoningEffort;
    return REASONING_EFFORTS.has(effort) ? { effort: effort as ReasoningEffort } : undefined;
  }
  const budget =
    provider === 'anthropic'
      ? asRecord(options.thinking)?.budgetTokens
      : provider === 'google'
        ? asRecord(options.thinkingConfig)?.thinkingBudget
        : undefined;
  return typeof budget === 'number' && budget > 0 ? { max_tokens: budget } : undefined;
}

/**
 * Gateway models are called through the OpenRouter client, which only reads `providerOptions.openrouter`.
 * Carry a reasoning setting given in the standard `openai`/`anthropic`/`google` options over to it,
 * preferring the model's own provider, so callers needn't know how the gateway is reached.
 */
function withGatewayReasoning(options: GatewayCallOptions, routerId: string): GatewayCallOptions {
  const providerOptions = options.providerOptions;
  if (!providerOptions || asRecord(providerOptions.openrouter)?.reasoning) return options;
  const modelProvider = routerId.split('/')[1];
  const order = [modelProvider, 'openai', 'anthropic', 'google'].filter(
    (p, i, all): p is string => !!p && all.indexOf(p) === i,
  );
  let reasoning: GatewayReasoning | undefined;
  for (const provider of order) {
    reasoning = reasoningFrom(provider, asRecord(providerOptions[provider]));
    if (reasoning) break;
  }
  if (!reasoning) return options;
  return {
    ...options,
    providerOptions: { ...providerOptions, openrouter: { ...providerOptions.openrouter, reasoning } },
  };
}

/**
 * Every request to the gateway's chat endpoint goes through a model built here, whichever gateway
 * or caller asked for it, so this is where its provider tools are made runnable.
 */
function withGatewayProviderTools(
  model: ReturnType<ReturnType<typeof createOpenRouter>['chat']>,
  routerId: string,
): GatewayLanguageModel {
  const doGenerate = model.doGenerate.bind(model);
  const doStream = model.doStream.bind(model);
  const prepare = (options: GatewayCallOptions) =>
    withGatewayReasoning(prepareToolsForMastraGateway(options, routerId), routerId);
  model.doGenerate = async options => doGenerate(prepare(options));
  model.doStream = async options => doStream(prepare(options));
  return markMastraGatewayChatModel(model) as unknown as GatewayLanguageModel;
}

/** The Gateway answered `/v1/models` with an error status. */
class GatewayCatalogError extends Error {
  constructor(readonly status: number) {
    super(`Gateway model catalog unavailable (${status})`);
  }
}

/**
 * Each Gateway URL and key's chat models. The Gateway's full catalog is ~3 MB, so it is shared by
 * every MastraGateway instance: a host that builds one per request (one per agent key) still
 * downloads it at most once per refresh, and answers from the last good list meanwhile.
 * Keyed by a hash of the key so the map holds no copy of it.
 */
export const gatewayChatModelCatalogs = new RefreshingCache<string, string[]>({
  refreshAfterMs: CATALOG_REFRESH_MS,
  retryAfterMs: CATALOG_RETRY_MS,
  // A list is ~20 kB, so this caps the cache at roughly 10 MB.
  maxEntries: 500,
  // A revoked or downgraded key must stop listing models it can no longer call.
  discardsValue: error => error instanceof GatewayCatalogError && (error.status === 401 || error.status === 403),
});

export class MastraGateway extends MastraModelGateway {
  readonly id = 'mastra';
  readonly name = 'Gateway';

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
      models = this.config?.customFetch
        ? await this.downloadChatModels(baseUrl, apiKey)
        : await gatewayChatModelCatalogs.get(this.catalogKey(baseUrl, apiKey), () =>
            this.downloadChatModels(baseUrl, apiKey),
          );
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

  private async downloadChatModels(baseUrl: string, apiKey: string): Promise<string[]> {
    const response = await (this.config?.customFetch ?? fetch)(`${baseUrl}/v1/models`, {
      headers: this.config?.customFetch ? withGatewayAuthHeader(apiKey) : { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new GatewayCatalogError(response.status);
    const body: unknown = await response.json();
    if (!body || typeof body !== 'object' || !('data' in body) || !Array.isArray(body.data)) {
      throw new Error('Gateway model catalog has an invalid response');
    }
    // The Mastra gateway model uses the OpenAI-compatible chat transport.
    // Models offered only through another endpoint cannot be selected here.
    return body.data
      .filter(
        (item): item is { id: string; endpoints: string[] } =>
          !!item &&
          typeof item === 'object' &&
          typeof item.id === 'string' &&
          Array.isArray(item.endpoints) &&
          item.endpoints.includes('chat'),
      )
      .map(item => item.id);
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

  resolveLanguageModel({
    modelId,
    providerId,
    apiKey,
    headers,
  }: {
    modelId: string;
    providerId: string;
    apiKey: string;
    headers?: Record<string, string>;
  }): GatewayLanguageModel {
    const baseURL = `${this.getBaseUrl()}/v1`;
    const fullModelId = `${providerId}/${modelId}`;

    if (this.config?.customFetch && providerId === 'anthropic') {
      // Anthropic OAuth path: use native Anthropic SDK (sends /messages, not /chat/completions)
      return createAnthropic({
        apiKey: 'oauth-gateway-placeholder',
        baseURL,
        headers: withGatewayAuthHeader(apiKey, headers),
        fetch: this.config.customFetch as any,
      })(modelId) as unknown as GatewayLanguageModel;
    }

    if (this.config?.customFetch) {
      // Non-Anthropic OAuth path: gateway key in GATEWAY_AUTH_HEADER, customFetch owns Authorization
      return withGatewayProviderTools(
        createOpenRouter({
          apiKey: 'oauth-gateway-placeholder',
          baseURL,
          headers: withGatewayAuthHeader(apiKey, headers),
          fetch: this.config.customFetch,
        }).chat(fullModelId),
        `mastra/${fullModelId}`,
      );
    }

    // API key path: gateway key goes via Authorization (standard flow)
    return withGatewayProviderTools(
      createOpenRouter({
        apiKey,
        baseURL,
        headers: {
          'User-Agent': MASTRA_USER_AGENT,
          ...headers,
        },
      }).chat(fullModelId),
      `mastra/${fullModelId}`,
    );
  }
}
