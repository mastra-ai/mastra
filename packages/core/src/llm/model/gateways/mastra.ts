import { createHash } from 'node:crypto';
import { createAnthropic } from '@ai-sdk/anthropic-v6';
import { createOpenRouter } from '@openrouter/ai-sdk-provider-v6';
import { z } from 'zod/v4';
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
  model.doGenerate = async options => doGenerate(prepareToolsForMastraGateway(options, routerId));
  model.doStream = async options => doStream(prepareToolsForMastraGateway(options, routerId));
  return markMastraGatewayChatModel(model) as unknown as GatewayLanguageModel;
}

/**
 * What models.dev knows about the models on offer. The gateway decides which models a key can call, but its v2 list says
 * nothing more about them: without release dates pickers can't tell a family's newest model from its oldest. Its ids are
 * OpenRouter's, so that registry entry describes them. A model the registry doesn't know yet has no facts.
 */
function registryFacts(models: string[]): Pick<ProviderConfig, 'modelReleaseDates' | 'deprecatedModels'> {
  const { modelReleaseDates = {}, deprecatedModels = [] }: Partial<ProviderConfig> =
    PROVIDER_REGISTRY['openrouter'] ?? {};
  const dated = models.flatMap(id =>
    Object.hasOwn(modelReleaseDates, id) ? [[id, modelReleaseDates[id]!] as const] : [],
  );
  const offered = new Set(models);
  const deprecated = deprecatedModels.filter(id => offered.has(id));
  return {
    modelReleaseDates: dated.length > 0 ? Object.fromEntries(dated) : undefined,
    deprecatedModels: deprecated.length > 0 ? deprecated : undefined,
  };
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
    let models = PROVIDER_REGISTRY['openrouter']?.models ?? [];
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
        ...registryFacts(models),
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
