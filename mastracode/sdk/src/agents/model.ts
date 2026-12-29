import type { ModelWithRetries, PromptSuggestionsConfig } from '@mastra/core/agent';
import type { AgentControllerRequestContext } from '@mastra/core/agent-controller';
import { ModelRouterLanguageModel } from '@mastra/core/llm';
import type { GatewayLanguageModel, IdentifiedModelConfig, MastraModelGatewayInterface } from '@mastra/core/llm';
import type { Mastra } from '@mastra/core/mastra';
import { MASTRA_THREAD_ID_KEY, RequestContext } from '@mastra/core/request-context';
import { readObjective, resolveGoalStore } from '@mastra/core/tools';
import { getRequestAccountSelection, isRequestAccountRoutingExhausted } from '../auth/account-routing-context.js';
import type { RequestContextReader } from '../auth/account-routing-context.js';
import { ProviderAuthRequiredError } from '../auth/provider-auth-error.js';
import type { CredentialStore, OAuthAccountRecord } from '../auth/types.js';
import { MODEL_ROUTE_MAX_ENTRIES } from '../constants.js';
import { MODEL_FALLBACK_STATE_KEY, parsePendingModelFallback } from '../model-fallback.js';
import type { ModelFallback, PendingModelFallback } from '../model-fallback.js';
import { resolveAutoOMModelId, toMemoryModelId } from '../onboarding/packs.js';
import {
  getCustomProviderId,
  loadSettings,
  MASTRA_GATEWAY_PROVIDER,
  resolveDefaultThinkingLevel,
  stripMastraCodeCustomProviderPrefix,
} from '../onboarding/settings.js';
import { AMAZON_BEDROCK_GATEWAY_ID, createAmazonBedrockGateway } from '../providers/amazon-bedrock-gateway.js';
import { GOOGLE_VERTEX_GATEWAY_ID, createGoogleVertexGateway } from '../providers/google-vertex-gateway.js';
import { findRouteModelIndex, normalizeLegacyModelId, parseCodexModelSelection } from '../providers/model-ids.js';
import type { MastraCodeState, ModelRoute, ModelRouteEntry } from '../schema.js';
import { isThinkingLevelSetting } from '../thinking.js';
import type { ThinkingLevelSetting } from '../thinking.js';
import {
  hasCredentialTenantResolver,
  prepareCredentialTenant,
  resolveCredentialScope,
  resolveCredentialStore,
  resolveTenantFromRequestContext,
  withCredentialTenantPreparation,
} from './credential-resolver.js';
import { resolveCustomProviders } from './custom-provider-source.js';
import {
  MASTRA_GATEWAY_PREFIX,
  MASTRACODE_GATEWAY_ID,
  MastraCodeGateway,
  getGlobalAuthStorage,
  hasProviderEnvironmentKey,
  reloadAuthStorage,
  stripMastraGatewayPrefix,
} from './mastracode-gateway.js';
import type { MastraCodeGatewayOptions } from './mastracode-gateway.js';

export {
  getAnthropicApiKey,
  getOpenAIApiKey,
  MASTRACODE_GATEWAY_ID,
  MastraCodeGateway,
  remapOpenAIModelForCodexOAuth,
  resolveAuth,
} from './mastracode-gateway.js';
export type { MastraCodeCustomProvider, MastraCodeGatewayOptions } from './mastracode-gateway.js';
export {
  setCredentialStoreProvider,
  hasCredentialStoreProvider,
  resolveTenantFromRequestContext,
} from './credential-resolver.js';
export type { CredentialTenant, CredentialStoreProvider } from './credential-resolver.js';
export {
  setCustomProvidersSource,
  hasCustomProvidersSource,
  resolveCustomProviders,
} from './custom-provider-source.js';
export type { CustomProvidersSource } from './custom-provider-source.js';

type ResolvedModel = GatewayLanguageModel | ModelRouterLanguageModel;
type ModelRequestHeaders = Record<string, string>;

function getAgentControllerHeaders(requestContext?: RequestContext): ModelRequestHeaders | undefined {
  const agentControllerContext = requestContext?.get('controller') as AgentControllerRequestContext<any> | undefined;
  const headers = {
    ...(agentControllerContext?.threadId ? { 'x-thread-id': agentControllerContext.threadId } : {}),
    ...(agentControllerContext?.resourceId ? { 'x-resource-id': agentControllerContext.resourceId } : {}),
  };

  return Object.keys(headers).length > 0 ? headers : undefined;
}

function accountCredential(account: OAuthAccountRecord) {
  const { type: _type, id: _id, label: _label, addedAt: _addedAt, active: _active, ...credential } = account;
  return { type: 'oauth' as const, ...credential };
}

export function createRequestScopedCredentialStore(
  base: CredentialStore,
  requestContext?: RequestContextReader,
): CredentialStore {
  const selectedId = (providerId: string) => getRequestAccountSelection(requestContext, providerId);
  const selectedAccount = (providerId: string) => {
    const accountInstanceId = selectedId(providerId);
    return accountInstanceId
      ? base.listAccounts?.(providerId).find(account => account.id === accountInstanceId)
      : undefined;
  };
  // Routing rejected every account for this provider on this request. Fail
  // closed on every credential read: falling through to `base` would use the
  // provider's active account — the exhausted one routing just refused.
  const rejectAll = (providerId: string) => isRequestAccountRoutingExhausted(requestContext, providerId);

  return {
    allowEnvironmentFallback: base.allowEnvironmentFallback,
    reload: () => base.reload(),
    get: providerId => {
      if (rejectAll(providerId)) return undefined;
      // A selection that no longer resolves (the account was removed between
      // routing and the credential read) must not fall through to the active
      // account — that is the account routing deliberately passed over.
      const accountInstanceId = selectedId(providerId);
      if (accountInstanceId === undefined) return base.get(providerId);
      const selected = selectedAccount(providerId);
      return selected ? accountCredential(selected) : undefined;
    },
    getStoredApiKey: providerId => {
      if (rejectAll(providerId)) return undefined;
      // The provider-wide `apikey:` slot is never the credential routing
      // selected, so serving it to a routed request is an OAuth -> API-key
      // fallback of the same provider — the one combination this feature
      // forbids. Unlike `get`, this read has no account argument to pass
      // through, so a selection fails it closed instead.
      if (selectedId(providerId) !== undefined) return undefined;
      return base.getStoredApiKey(providerId);
    },
    getApiKey: providerId =>
      rejectAll(providerId) ? Promise.resolve(undefined) : base.getApiKey(providerId, selectedId(providerId)),
    getOAuthCredential: base.getOAuthCredential
      ? providerId =>
          rejectAll(providerId)
            ? Promise.resolve(undefined)
            : base.getOAuthCredential!(providerId, selectedId(providerId))
      : undefined,
    listAccounts: base.listAccounts ? providerId => base.listAccounts!(providerId) : undefined,
    getActiveAccount: base.getActiveAccount ? providerId => base.getActiveAccount!(providerId) : undefined,
    activateAccount: base.activateAccount
      ? (providerId, accountInstanceId) => base.activateAccount!(providerId, accountInstanceId)
      : undefined,
    removeAccount: base.removeAccount
      ? (providerId, accountInstanceId) => base.removeAccount!(providerId, accountInstanceId)
      : undefined,
  };
}

export function createMastraCodeGateway(options: MastraCodeGatewayOptions): MastraCodeGateway {
  return new MastraCodeGateway(options);
}

export function createMastraCodeModelCatalogProvider(gateway: MastraModelGatewayInterface) {
  return gateway instanceof MastraCodeGateway
    ? gateway.createModelCatalogProvider()
    : MastraCodeGateway.createModelCatalogProvider(gateway);
}

/**
 * Placeholder for future model ID normalization.
 * Currently returns the input unchanged, but exists as a seam
 * for aliasing, casing fixes, or validation in the future.
 */
export function resolveModelId(modelId: string): string {
  return modelId;
}

/**
 * Resolve a model ID to the correct provider instance.
 * Shared by the main agent, observer, and reflector.
 *
 * - For anthropic/* models: Uses stored OAuth credentials when present, otherwise direct API key
 * - For openai/* models: Uses OAuth when configured, otherwise direct API key from AuthStorage
 * - For moonshotai/* models: Uses Moonshot AI Anthropic-compatible endpoint
 * - For all other providers: Uses Mastra's model router (models.dev gateway)
 */
export function resolveModel(
  modelId: string,
  options?: {
    thinkingLevel?: ThinkingLevelSetting;
    remapForCodexOAuth?: boolean;
    requestContext?: RequestContext;
  },
): ResolvedModel {
  if (!hasCredentialTenantResolver()) return resolveModelForRequest(modelId, options);
  const createRequestModel = () => {
    const requestContext = options?.requestContext ? new RequestContext(options.requestContext.entries()) : undefined;
    // The router supplies stable SDK metadata and adapts whichever provider the refreshed policy selects.
    // Each invocation owns its policy context and model cache, including concurrent OM and subagent calls.
    return new ModelRouterLanguageModel({ id: `${MASTRACODE_GATEWAY_ID}/${modelId}` }, [
      {
        id: MASTRACODE_GATEWAY_ID,
        name: 'Request-scoped MastraCode',
        fetchProviders: async () => ({}),
        buildUrl: () => undefined,
        getApiKey: async () => '',
        resolveAuth: () => ({ apiKey: 'request-scoped' }),
        resolveLanguageModel: async () => {
          await prepareCredentialTenant(requestContext);
          return resolveModelForRequest(modelId, { ...options, requestContext });
        },
      },
    ]);
  };
  // Each model call and each control call (provider lookups, memory-ownership checks) gets its own
  // router and context clone, so no call prepares credentials on a clone another call is using.
  // Only the stream transport is read back from the latest streamed call, which set it.
  const baseModel = createRequestModel();
  let lastCallModel = baseModel;
  return new Proxy(baseModel, {
    get(_target, property) {
      if (property === 'supportedUrls') return createRequestModel().supportedUrls;
      if (property === 'doStream' || property === 'doGenerate') {
        return async (...args: unknown[]) => {
          const refreshed = createRequestModel();
          lastCallModel = refreshed;
          return Reflect.apply(Reflect.get(refreshed, property), refreshed, args);
        };
      }
      if (property === '_getStreamTransport') return lastCallModel._getStreamTransport.bind(lastCallModel);
      const value = Reflect.get(baseModel, property, baseModel);
      if (typeof value !== 'function' || property === 'constructor') return value;
      return (...args: unknown[]) => {
        const model = createRequestModel();
        return Reflect.apply(Reflect.get(model, property), model, args);
      };
    },
  });
}

/** Whether a model id resolves to a custom provider. A `mastra/...` id never does. */
function isCustomProviderModel(modelId: string, customProviders: Array<{ name: string }>): boolean {
  const input = stripMastraCodeCustomProviderPrefix(normalizeLegacyModelId(modelId), customProviders);
  if (input.startsWith(MASTRA_GATEWAY_PREFIX)) return false;
  const providerId = input.split('/', 1)[0];
  return customProviders.some(provider => getCustomProviderId(provider.name) === providerId);
}

function resolveModelForRequest(modelId: string, options?: Parameters<typeof resolveModel>[1]): GatewayLanguageModel {
  reloadAuthStorage();
  const headers = getAgentControllerHeaders(options?.requestContext);
  const settings = loadSettings();
  // Deployed web registers a custom providers source (DB-backed, tenant
  // scoped); when registered it is authoritative and settings.json custom
  // providers are ignored. Undefined = local settings-based behavior.
  const customProviders = resolveCustomProviders(options?.requestContext) ?? settings.customProviders;
  // `:fast` asks for Codex Fast only on the built-in OpenAI provider. A custom
  // provider named "OpenAI" shares its id, and there the suffix is part of the
  // model name, so look for a custom provider before reading it.
  const { modelId: canonicalModelId, codexServiceTier } = isCustomProviderModel(modelId, customProviders)
    ? { modelId }
    : parseCodexModelSelection(modelId);
  // Older versions cataloged Bedrock, Copilot and Kimi under the MastraCode
  // gateway namespace, and Kimi under its own `kimi-for-coding` provider. Map
  // already-saved ids (packs, OM settings, thread metadata) to current ids.
  const legacyNormalizedInput = normalizeLegacyModelId(canonicalModelId);
  // Ids selected from the shared /models catalog were previously persisted in
  // the gateway-qualified `mastracode/<customProviderId>/<model>` form, which
  // parses the provider as `mastracode` and breaks provider config lookup.
  // Normalize at resolution time (in addition to stripping at selection time)
  // so already-saved ids and any surface that persists the raw catalog id
  // still resolve to the custom provider.
  const normalizedInput = stripMastraCodeCustomProviderPrefix(legacyNormalizedInput, customProviders);
  const isMastraGatewayModel = normalizedInput.startsWith(MASTRA_GATEWAY_PREFIX);
  const normalizedModelId = stripMastraGatewayPrefix(normalizedInput);
  const [providerId, ...modelParts] = normalizedModelId.split('/');
  const bareModelId = modelParts.join('/');
  if (!providerId || !bareModelId) {
    throw new Error(`Invalid model id: ${modelId}`);
  }

  // Deployed hosts resolve exactly the trusted policy's credential scope.
  // Only local mode falls back to global AuthStorage.
  const tenantCredentialStore = resolveCredentialStore(options?.requestContext);
  const baseCredentialStore = tenantCredentialStore ?? getGlobalAuthStorage();

  if (providerId === AMAZON_BEDROCK_GATEWAY_ID) {
    // Bedrock authenticates through the server process's AWS credential chain,
    // never a tenant credential. A tenant store only lets it through when the
    // operator opted the deployment in.
    if (
      tenantCredentialStore?.allowEnvironmentFallback === false &&
      !tenantCredentialStore.allowsDeploymentCredentials?.(AMAZON_BEDROCK_GATEWAY_ID)
    ) {
      throw new ProviderAuthRequiredError(
        'Amazon Bedrock is not enabled for this Factory deployment. The operator must provide AWS credentials to the server and set FACTORY_DEPLOYMENT_MODEL_PROVIDERS=amazon-bedrock.',
      );
    }
    const bedrockGateway = createAmazonBedrockGateway();
    const routerId = `${AMAZON_BEDROCK_GATEWAY_ID}/${bareModelId}`;
    const auth = bedrockGateway.resolveAuth({
      gatewayId: AMAZON_BEDROCK_GATEWAY_ID,
      providerId: AMAZON_BEDROCK_GATEWAY_ID,
      modelId: bareModelId,
      routerId,
    });
    return bedrockGateway.resolveLanguageModel({
      providerId: AMAZON_BEDROCK_GATEWAY_ID,
      modelId: bareModelId,
      apiKey: auth?.apiKey ?? '',
      headers,
    });
  }

  if (providerId === GOOGLE_VERTEX_GATEWAY_ID) {
    if (
      tenantCredentialStore?.allowEnvironmentFallback === false &&
      !tenantCredentialStore.allowsDeploymentCredentials?.(GOOGLE_VERTEX_GATEWAY_ID)
    ) {
      throw new ProviderAuthRequiredError(
        'Google Vertex AI is not enabled for this Factory deployment. The operator must configure Application Default Credentials, GOOGLE_VERTEX_PROJECT, GOOGLE_VERTEX_LOCATION, and FACTORY_DEPLOYMENT_MODEL_PROVIDERS=google-vertex.',
      );
    }

    const vertexGateway = createGoogleVertexGateway();
    const auth = vertexGateway.resolveAuth({
      gatewayId: GOOGLE_VERTEX_GATEWAY_ID,
      providerId: GOOGLE_VERTEX_GATEWAY_ID,
      modelId: bareModelId,
      routerId: normalizedModelId,
    });
    if (!auth) {
      throw new Error(
        'Google Vertex ADC requires GOOGLE_VERTEX_PROJECT and GOOGLE_VERTEX_LOCATION. Configure Application Default Credentials in the deployment environment.',
      );
    }

    return vertexGateway.resolveLanguageModel({
      providerId: GOOGLE_VERTEX_GATEWAY_ID,
      modelId: bareModelId,
      apiKey: auth.apiKey ?? '',
      headers,
    });
  }

  const routerId = `${MASTRACODE_GATEWAY_ID}/${normalizedModelId}`;

  const mgApiKey = mastraGatewayApiKey(tenantCredentialStore);
  const rawGatewayBase =
    settings.memoryGateway?.baseUrl ?? process.env['MASTRA_GATEWAY_URL'] ?? 'https://gateway-api.mastra.ai';
  const credentialStore = createRequestScopedCredentialStore(baseCredentialStore, options?.requestContext);
  const gateway = createMastraCodeGateway({
    mastraGatewayBaseUrl: rawGatewayBase.replace(/\/+$/, '').replace(/\/v1$/, ''),
    mastraGatewayApiKey: mgApiKey,
    routeThroughMastraGateway: Boolean(mgApiKey && isMastraGatewayModel),
    thinkingLevel: options?.thinkingLevel,
    // A `mastra/...` model was chosen for the gateway. Without a gateway key it
    // falls back to the built-in provider, never to a custom endpoint that
    // happens to share the provider id.
    customProviders: isMastraGatewayModel ? [] : customProviders,
    credentialStore,
  });

  const auth = gateway.resolveAuth({
    gatewayId: MASTRACODE_GATEWAY_ID,
    providerId,
    modelId: bareModelId,
    routerId,
  });

  if (!auth && credentialStore?.allowEnvironmentFallback === false) {
    // Scopes are exclusive, so name the one in effect: otherwise a user with a
    // personal sign-in can't tell why an organization-scoped Factory fails.
    const factoryScope = resolveCredentialScope(options?.requestContext) === 'factory';
    // Nobody chose this model, so naming it would only confuse.
    const unchosenModel = isUnchosenModel(options?.requestContext, modelId);
    // Connecting a provider can't help here, whoever does it: only the routing decides which credentials apply.
    if (!factoryScope && resolveTenantFromRequestContext(options?.requestContext)?.noPersonalCredentials) {
      const missing = unchosenModel
        ? 'No model is set for this chat.'
        : `No usable ${providerId} credential is available for ${normalizedModelId}.`;
      // A chat that already started keeps its unset model when the routing changes.
      const next = unchosenModel ? 'pick a model in this chat' : 'try again';
      throw new ProviderAuthRequiredError(
        `${missing} This session runs as the Factory, which has no personal credentials, but model routing sends it to personal ones. Switch model routing to Factory under Settings → Models, then ${next}.`,
      );
    }
    if (unchosenModel) {
      throw new ProviderAuthRequiredError(
        factoryScope
          ? 'No model is set for this chat, and the organization has no usable model provider. Add one under Settings → Models, then start a new chat or pick a model in this one.'
          : 'No model is set for this chat, and its owner has no usable model provider. Connect one under Settings → Models, then start a new chat or pick a model in this one.',
      );
    }
    throw new ProviderAuthRequiredError(
      factoryScope
        ? `No usable ${providerId} credential is available for ${normalizedModelId}. This Factory uses organization credentials only, so personal provider sign-ins don't apply. Add an organization credential, then try again.`
        : `No usable ${providerId} credential is available for ${normalizedModelId}. This Factory uses personal credentials only, so organization credentials don't apply. Connect the provider, then try again.`,
    );
  }

  return gateway.resolveLanguageModel({
    providerId,
    modelId: bareModelId,
    apiKey: auth?.apiKey ?? '',
    headers,
    codexServiceTier,
  });
}

/** Whether the session started on this built-in model because nobody had chosen one. */
function isUnchosenModel(requestContext: RequestContext | undefined, modelId: string): boolean {
  const controller = requestContext?.get('controller') as { state?: Partial<MastraCodeState> } | undefined;
  return controller?.state?.factoryUnchosenModelId === modelId;
}

/** A tenant's own gateway key wins over the server's, so each org is billed to its own Mastra account. */
function mastraGatewayApiKey(tenantCredentialStore: CredentialStore | undefined): string | undefined {
  return (
    tenantCredentialStore?.getStoredApiKey(MASTRA_GATEWAY_PROVIDER)?.trim() ||
    MastraCodeGateway.getMastraGatewayApiKey()
  );
}

/**
 * Which provider-executed web search tool fits the transport a model resolves to:
 * - `anthropic` / `openai`: the native provider API (direct keys, and Claude or
 *   Codex OAuth, which keep the native API even through the Mastra gateway).
 * - `mastra-gateway`: a `mastra/` alias with a gateway key and no OAuth, which
 *   `resolveModelForRequest` sends to the gateway's OpenRouter chat endpoint.
 * Other providers have no built-in search. Mirrors the routing in
 * `resolveModelForRequest` and `MastraCodeGateway`, so the registered tool and
 * the prompt guidance follow the request the model will actually make.
 */
export type ProviderWebSearchRoute = 'anthropic' | 'openai' | 'mastra-gateway';

/** Credential ids whose OAuth sign-in keeps the native provider API through the gateway. */
const NATIVE_OAUTH_CREDENTIAL_IDS = { anthropic: 'anthropic', openai: 'openai-codex' } as const;

/** The provider whose credentials decide a gateway alias's route, or its fixed route otherwise. */
function classifyWebSearchModel(
  modelId: string | undefined,
): { route: ProviderWebSearchRoute | undefined } | { gatewayProvider: keyof typeof NATIVE_OAUTH_CREDENTIAL_IDS } {
  if (!modelId) return { route: undefined };
  const normalizedInput = normalizeLegacyModelId(modelId);
  const providerId = stripMastraGatewayPrefix(normalizedInput).split('/')[0];
  if (providerId !== 'anthropic' && providerId !== 'openai') return { route: undefined };
  return normalizedInput.startsWith(MASTRA_GATEWAY_PREFIX) ? { gatewayProvider: providerId } : { route: providerId };
}

/**
 * Prepares tenant credential policy when the web search route depends on it and the
 * request hasn't been prepared yet. Model resolution prepares its own context only when
 * the model is invoked, after tools and instructions are built. Returns undefined when
 * there is nothing to prepare, so callers can stay synchronous.
 */
export function prepareProviderWebSearchRoute(
  modelId: string | undefined,
  options?: { requestContext?: RequestContextReader },
): Promise<void> | undefined {
  const requestContext = options?.requestContext;
  if (!hasCredentialTenantResolver() || !(requestContext instanceof RequestContext)) return undefined;
  if (resolveTenantFromRequestContext(requestContext)) return undefined;
  if (!('gatewayProvider' in classifyWebSearchModel(modelId))) return undefined;
  return prepareCredentialTenant(requestContext);
}

export function resolveProviderWebSearchRoute(
  modelId: string | undefined,
  options?: { requestContext?: RequestContextReader },
): ProviderWebSearchRoute | undefined {
  const model = classifyWebSearchModel(modelId);
  if (!('gatewayProvider' in model)) return model.route;
  const providerId = model.gatewayProvider;

  reloadAuthStorage();
  const tenantCredentialStore = resolveCredentialStore(options?.requestContext);
  const credentialStore = createRequestScopedCredentialStore(
    tenantCredentialStore ?? getGlobalAuthStorage(),
    options?.requestContext,
  );
  if (credentialStore.get(NATIVE_OAUTH_CREDENTIAL_IDS[providerId])?.type === 'oauth') return providerId;
  return mastraGatewayApiKey(tenantCredentialStore) ? 'mastra-gateway' : providerId;
}

/**
 * Whether `resolveModel` can authenticate a provider for this request, using the
 * same credential lookup: the tenant store in deployed Factory (no environment
 * keys), otherwise local auth and then the provider's environment keys.
 */
export function canUseProvider(providerId: string, options?: { requestContext?: RequestContext }): boolean {
  reloadAuthStorage();
  const baseCredentialStore = resolveCredentialStore(options?.requestContext) ?? getGlobalAuthStorage();
  const credentialStore = createRequestScopedCredentialStore(baseCredentialStore, options?.requestContext);
  const gateway = createMastraCodeGateway({
    mastraGatewayBaseUrl: '',
    routeThroughMastraGateway: false,
    customProviders: resolveCustomProviders(options?.requestContext) ?? loadSettings().customProviders,
    credentialStore,
  });
  const auth = gateway.resolveAuth({
    gatewayId: MASTRACODE_GATEWAY_ID,
    providerId,
    modelId: '',
    routerId: `${MASTRACODE_GATEWAY_ID}/${providerId}`,
  });
  if (auth) return true;
  // resolveModel lets the models.dev gateway read environment keys only when the store allows it.
  return credentialStore.allowEnvironmentFallback !== false && hasProviderEnvironmentKey(providerId);
}

export interface ThinkingRequestContext {
  state?: { thinkingLevel?: unknown };
  session?: { modeId?: string };
}
/**
 * Resolve the effective thinking level for the current request.
 *
 * Precedence:
 *   1. Session override (`state.thinkingLevel`, set via /think or the session
 *      settings panel).
 *   2. The host's default for this request (`hostDefault`), when the host
 *      stores thinking defaults itself (the Factory keeps one per Factory).
 *   3. Per-mode default from settings (`models.modeThinkingDefaults[mode]`),
 *      only when the context carries a session mode.
 *   4. Global default (`preferences.thinkingLevel`).
 *
 * Resolved when a run starts (not seeded at session start) so configuration
 * changes apply to the next run of every session — including automated
 * (rule-driven) Factory runs that nobody ever opens interactively. A run keeps
 * the level it started with; see {@link pinnedRunThinkingLevel}.
 */
export function resolveRequestThinkingLevel(
  agentControllerContext: ThinkingRequestContext | undefined,
  settingsPath?: string,
  hostDefault?: ThinkingLevelSetting,
): ThinkingLevelSetting {
  const override = agentControllerContext?.state?.thinkingLevel;
  if (isThinkingLevelSetting(override)) return override;
  if (hostDefault) return hostDefault;
  const modeId = agentControllerContext?.session?.modeId;
  return resolveDefaultThinkingLevel(loadSettings(settingsPath), modeId).level;
}

/** The thinking level's key among the run's pins. */
const THINKING_LEVEL_RUN_PIN = 'mastracodeThinkingLevel';

/**
 * The thinking level the run this request belongs to started with, once a server has resolved its
 * model. A server that runs a later step of the run or resumes it reads this instead of resolving
 * the level again: the session level, the host default and the settings file it would resolve
 * from can all have changed, or differ on that server.
 */
export function pinnedRunThinkingLevel(
  controller: Pick<AgentControllerRequestContext, 'runPins'> | undefined,
): ThinkingLevelSetting | undefined {
  const pinned = controller?.runPins?.get(THINKING_LEVEL_RUN_PIN);
  return isThinkingLevelSetting(pinned) ? pinned : undefined;
}

/**
 * The session state a run's thinking level is first resolved from. A run that pins its level reads
 * the session as it is when the run starts: `state` was captured when the request was built, and a
 * follow-up can wait in a queue after that while the user changes the level. Without pins nothing
 * would keep later resolutions on that level, so the captured state is used as before.
 */
export function runStartThinkingState(
  controller:
    | (Pick<AgentControllerRequestContext, 'runPins'> & {
        state?: { thinkingLevel?: unknown };
        getState?: () => { thinkingLevel?: unknown } | undefined;
      })
    | undefined,
): { thinkingLevel?: unknown } | undefined {
  return controller?.runPins ? (controller.getState?.() ?? controller.state) : controller?.state;
}

const HOST_MODEL_ROUTE_CONTEXT_KEY = 'mastracodeHostModelRoute';
const HOST_MODEL_ROUTE_START_CONTEXT_KEY = 'mastracodeHostModelRouteStart';
const HOST_MODEL_ROUTE_POSITION_CONTEXT_KEY = 'mastracodeHostModelRoutePosition';

/**
 * How long a host route keeps starting on the model that served after a fallback.
 * A rate-limited first model then costs one failed call an hour instead of one a run,
 * and a session picked up another day starts on its first model again.
 */
export const HOST_FALLBACK_STICKY_MS = 60 * 60 * 1000;

export function setHostModelRoute(requestContext: RequestContext, route: readonly ModelFallback[] | undefined): void {
  requestContext.delete(HOST_MODEL_ROUTE_POSITION_CONTEXT_KEY);
  requestContext.delete(HOST_MODEL_ROUTE_START_CONTEXT_KEY);
  if (!route) {
    requestContext.delete(HOST_MODEL_ROUTE_CONTEXT_KEY);
    return;
  }
  const [primary, ...fallbacks] = route;
  const entries = primary
    ? [primary, ...modelFallbacksToTry(primary.modelId, fallbacks, requestContext)].map(hostRouteEntry)
    : [];
  requestContext.set(HOST_MODEL_ROUTE_CONTEXT_KEY, entries);
}

/**
 * Starts the request's host route on the model that served after a fallback on this thread,
 * when that fallback is less than {@link HOST_FALLBACK_STICKY_MS} old. Call it after
 * {@link setHostModelRoute}.
 */
export async function startHostModelRouteOnRecentFallback(requestContext: RequestContext): Promise<void> {
  const entries = storedHostModelRoute(requestContext);
  if (!entries || entries.length < 2) return;
  // Read from the thread, not from session state: only the thread survives a restart
  // and is shared by every server instance.
  const controller = requestContext.get('controller') as
    | Pick<AgentControllerRequestContext, 'getThreadSetting' | 'threadId'>
    | undefined;
  // The record only saves a call to a failing model: when it can't be read, run the route from its start.
  const stored = await controller?.getThreadSetting?.(MODEL_FALLBACK_STATE_KEY).catch(() => undefined);
  const pending = parsePendingModelFallback(stored);
  const start = hostRouteStart(entries, pendingFallbackOfThread(pending, controller?.threadId));
  if (start > 0) requestContext.set(HOST_MODEL_ROUTE_START_CONTEXT_KEY, start);
}

/** The host route's key among the run's pins. */
const HOST_MODEL_ROUTE_RUN_PIN = 'mastracodeHostModelRoute';

/**
 * Puts the host's model route for the request on its context, resolving it once per run. The
 * first resolution pins the route with the run, and a server that runs a later step of the run
 * or resumes it reuses that route. The host resolves it from a selection that can change while
 * the run is in progress (the thread's pick, a pack's models), so resolving it again there would
 * give those steps another model. The start on a recent fallback is still read each time: the
 * run records it on the thread for every server.
 */
export async function resolveRunHostModelRoute(
  requestContext: RequestContext,
  resolveRoute: () => readonly ModelFallback[] | undefined | Promise<readonly ModelFallback[] | undefined>,
): Promise<void> {
  const runPins = (requestContext.get('controller') as Pick<AgentControllerRequestContext, 'runPins'> | undefined)
    ?.runPins;
  const pinned = runPins?.get(HOST_MODEL_ROUTE_RUN_PIN);
  if (Array.isArray(pinned)) {
    requestContext.delete(HOST_MODEL_ROUTE_POSITION_CONTEXT_KEY);
    requestContext.delete(HOST_MODEL_ROUTE_START_CONTEXT_KEY);
    requestContext.set(HOST_MODEL_ROUTE_CONTEXT_KEY, pinned);
  } else if (pinned === null) {
    // The run started without a host route, and keeps none if the host has one by now.
    setHostModelRoute(requestContext, undefined);
  } else {
    setHostModelRoute(requestContext, await resolveRoute());
    runPins?.set(HOST_MODEL_ROUTE_RUN_PIN, storedHostModelRoute(requestContext) ?? null);
  }
  await startHostModelRouteOnRecentFallback(requestContext);
}

function hostRouteStart(entries: ModelRouteEntry[], pending: PendingModelFallback | null): number {
  const routeEntryIds = pending?.routeEntryIds;
  if (!routeEntryIds || routeEntryIds.length !== entries.length) return 0;
  if (!entries.every((entry, index) => entry.id === routeEntryIds[index])) return 0;
  // Also false for an unreadable date, and for one further ahead than the window (clock skew).
  if (!(Math.abs(Date.now() - Date.parse(pending.at)) < HOST_FALLBACK_STICKY_MS)) return 0;
  return Math.max(0, routeEntryIds.indexOf(pending.toEntryId));
}

function pendingFallbackOfThread(pending: PendingModelFallback | null, threadId: unknown): PendingModelFallback | null {
  return pending && (pending.threadId === undefined || pending.threadId === threadId) ? pending : null;
}

/** The request's host route in the host's order, wherever the request starts in it. */
function storedHostModelRoute(requestContext: RequestContextReader | undefined): ModelRouteEntry[] | undefined {
  return requestContext?.get(HOST_MODEL_ROUTE_CONTEXT_KEY) as ModelRouteEntry[] | undefined;
}

function hostModelRoute(requestContext: RequestContextReader | undefined): ModelRouteEntry[] | undefined {
  const entries = storedHostModelRoute(requestContext);
  const start = requestContext?.get(HOST_MODEL_ROUTE_START_CONTEXT_KEY);
  // Turned, not cut: the entries before the start stay reachable when the model that served fails in turn.
  return entries && typeof start === 'number' ? [...entries.slice(start), ...entries.slice(0, start)] : entries;
}

export function hostModelRouteEntryIds(requestContext: RequestContextReader | undefined): string[] | undefined {
  return storedHostModelRoute(requestContext)?.map(entry => entry.id);
}

export function advanceHostModelRoute(requestContext: RequestContext): void {
  requestContext.set(HOST_MODEL_ROUTE_POSITION_CONTEXT_KEY, hostModelRoutePosition(requestContext) + 1);
}

function hostModelRoutePosition(requestContext: RequestContextReader | undefined): number {
  const position = requestContext?.get(HOST_MODEL_ROUTE_POSITION_CONTEXT_KEY);
  return typeof position === 'number' ? position : 0;
}

/** The host route's model IDs from the model serving this attempt onward, or `undefined` without a host route. */
export function activeHostRouteModelIds(requestContext: RequestContextReader | undefined): string[] | undefined {
  return hostModelRoute(requestContext)
    ?.slice(hostModelRoutePosition(requestContext))
    .map(entry => entry.modelId);
}

export function requestRouteHasNextModel(
  requestContext: RequestContextReader | undefined,
  controller: Parameters<typeof requestModelRoute>[1],
): boolean {
  const route = requestModelRoute(requestContext, controller);
  const position = route.host ? hostModelRoutePosition(requestContext) : 0;
  return route.entries.length - 1 > position;
}

/** The route entry the request runs on now: a host route's current position, else the route's first entry. */
export function requestRouteEntry(
  requestContext: RequestContextReader | undefined,
  controller: Parameters<typeof requestModelRoute>[1],
): ModelRouteEntry | undefined {
  const route = requestModelRoute(requestContext, controller);
  return route.entries[route.host ? hostModelRoutePosition(requestContext) : 0];
}

function modelFallbacksToTry(
  primaryModelId: string,
  fallbacks: readonly ModelFallback[],
  requestContext: RequestContext,
): ModelFallback[] {
  const usable: ModelFallback[] = [];
  const seen = new Set([primaryModelId]);
  for (const fallback of fallbacks) {
    if (seen.has(fallback.modelId)) continue;
    seen.add(fallback.modelId);
    if (canAuthenticateModel(fallback.modelId, requestContext)) usable.push(fallback);
  }
  return usable;
}

function hostRouteEntry({ modelId, thinkingLevel }: ModelFallback): ModelRouteEntry {
  return { id: modelId, label: modelId, modelId, ...(thinkingLevel ? { thinkingLevel } : {}) };
}

interface RequestModelRoute {
  entries: ModelRouteEntry[];
  host: boolean;
  modelId: string | undefined;
  thinkingLevel: ThinkingLevelSetting | undefined;
}

export function requestModelRoute(
  requestContext: RequestContextReader | undefined,
  controller:
    | { getState?: () => Record<string, unknown> | undefined; threadId?: unknown; session?: { modelId?: unknown } }
    | undefined,
): RequestModelRoute {
  const sessionModelId = typeof controller?.session?.modelId === 'string' ? controller.session.modelId : undefined;
  const hostRoute = hostModelRoute(requestContext);
  if (hostRoute) {
    return {
      entries: hostRoute,
      host: true,
      modelId: hostRoute[0]?.modelId ?? sessionModelId,
      thinkingLevel: hostRoute[0]?.thinkingLevel,
    };
  }
  const { entries, pending, pendingIndex } = sessionModelRoute(controller?.getState?.(), controller?.threadId);
  const modelId = pending?.toModelId ?? sessionModelId;
  const startIndex = pending ? pendingIndex : findRouteModelIndex(entries, modelId);
  const active = startIndex < 0 ? [] : entries.slice(startIndex);
  return {
    entries: findRouteModelIndex(active, modelId) === 0 ? active : [],
    host: false,
    modelId,
    thinkingLevel: undefined,
  };
}

function sessionModelRoute(
  state: { modelRoute?: unknown; [MODEL_FALLBACK_STATE_KEY]?: unknown } | undefined,
  threadId: unknown,
) {
  const route = (state?.modelRoute as ModelRoute | undefined)?.entries;
  const entries = Array.isArray(route) ? route.slice(0, MODEL_ROUTE_MAX_ENTRIES) : [];
  const pending = parsePendingModelFallback(state?.[MODEL_FALLBACK_STATE_KEY]);
  const threadPending = pending?.routeEntryIds ? null : pendingFallbackOfThread(pending, threadId);
  const pendingIndex = threadPending ? entries.findIndex(entry => entry.id === threadPending.toEntryId) : -1;
  return { entries, pending: threadPending, pendingIndex };
}

function canAuthenticateModel(modelId: string, requestContext: RequestContext): boolean {
  try {
    resolveModelForRequest(modelId, { requestContext });
    return true;
  } catch {
    return false;
  }
}

/**
 * Dynamic model function that reads the current model and optional ordered
 * fallback route from controller state. Route entry ids are opaque host-owned
 * identifiers; repeated ids receive occurrence suffixes because core tracks the
 * active fallback index by id across agentic steps.
 */
export function getDynamicModel(
  { requestContext }: { requestContext: RequestContext },
  settingsPath?: string,
  {
    modeless = false,
    defaultThinkingLevel,
    pinThinkingLevel = false,
    thinkingState,
  }: {
    modeless?: boolean;
    defaultThinkingLevel?: ThinkingLevelSetting;
    /** Resolve the thinking level once per run and reuse it on every server; see {@link pinnedRunThinkingLevel}. */
    pinThinkingLevel?: boolean;
    /**
     * The session state to resolve the level from, when the caller already read it to choose
     * `defaultThinkingLevel`. Reading it twice could see two different levels.
     */
    thinkingState?: { thinkingLevel?: unknown };
  } = {},
): IdentifiedModelConfig | ModelWithRetries[] {
  const controller = requestContext.get('controller') as AgentControllerRequestContext<any> | undefined;
  const {
    entries: activeRoute,
    modelId,
    thinkingLevel: primaryThinkingLevel,
  } = requestModelRoute(requestContext, controller);
  if (!modelId) {
    if (!controller) {
      throw new Error(
        'No model available: this run started without a controller session context, so no model selection could be resolved.',
      );
    }
    throw new Error('No model selected. Use /models to select a model first.');
  }

  const pinnedThinkingLevel = pinThinkingLevel ? pinnedRunThinkingLevel(controller) : undefined;
  const levelState = thinkingState ?? (pinThinkingLevel ? runStartThinkingState(controller) : controller?.state);
  const thinkingLevel =
    pinnedThinkingLevel ??
    resolveRequestThinkingLevel(
      modeless ? { state: levelState } : { state: levelState, session: controller?.session },
      settingsPath,
      defaultThinkingLevel,
    );
  if (pinThinkingLevel && !pinnedThinkingLevel) controller?.runPins?.set(THINKING_LEVEL_RUN_PIN, thinkingLevel);
  const resolveOptions = { thinkingLevel, remapForCodexOAuth: true, requestContext } as const;
  // Label each resolved model with its full ID: the resolved gateway model only
  // knows its bare provider model, and Memory's `'auto'` reads this label.
  const primary = identifyModel(
    modelId,
    resolveModel(modelId, { ...resolveOptions, thinkingLevel: primaryThinkingLevel ?? thinkingLevel }),
  );
  if (activeRoute.length < 2) return primary;

  const firstId =
    typeof activeRoute[0]?.id === 'string' && activeRoute[0].id.length > 0 ? activeRoute[0].id : undefined;
  if (!firstId) return primary;

  const entries: ModelWithRetries[] = [{ id: firstId, model: primary }];
  const appearances = new Map<string, number>([[firstId, 1]]);
  for (const routeEntry of activeRoute.slice(1)) {
    if (
      typeof routeEntry.id !== 'string' ||
      routeEntry.id.length === 0 ||
      typeof routeEntry.modelId !== 'string' ||
      routeEntry.modelId.length === 0
    ) {
      break;
    }
    let entryModel: ResolvedModel;
    try {
      entryModel = resolveModel(routeEntry.modelId, {
        ...resolveOptions,
        thinkingLevel: routeEntry.thinkingLevel ?? thinkingLevel,
      });
    } catch {
      break;
    }
    const occurrence = (appearances.get(routeEntry.id) ?? 0) + 1;
    appearances.set(routeEntry.id, occurrence);
    entries.push({
      id: occurrence === 1 ? routeEntry.id : `${routeEntry.id}#${occurrence}`,
      model: identifyModel(routeEntry.modelId, entryModel),
    });
  }

  return entries.length < 2 ? primary : entries;
}

function identifyModel(modelId: string, model: ResolvedModel): IdentifiedModelConfig {
  return { model, id: toMemoryModelId(parseCodexModelSelection(modelId).modelId) };
}

/**
 * The active model route for memory: the session route, starting at a pending
 * fallback hop captured for this thread.
 */
export function getActiveMemoryRoute(
  state: { modelRoute?: unknown; [MODEL_FALLBACK_STATE_KEY]?: unknown } | undefined,
  threadId?: string | null,
): ModelRouteEntry[] {
  const { entries, pendingIndex } = sessionModelRoute(state, threadId);
  return pendingIndex >= 0 ? entries.slice(pendingIndex) : entries;
}

/**
 * The memory model the active route applies to both OM roles: `'auto'`, the
 * first concrete memory model, or `undefined` when the route sets none (both
 * roles then follow their `/om` settings).
 */
export function getActiveRouteMemoryModelId(
  state: Readonly<Record<string, unknown>> | undefined,
  threadId?: string | null,
): string | undefined {
  const route = getActiveMemoryRoute(state, threadId);
  if (route[0]?.memoryModelId === 'auto') return 'auto';
  return route.find(
    candidate =>
      typeof candidate.memoryModelId === 'string' && candidate.memoryModelId && candidate.memoryModelId !== 'auto',
  )?.memoryModelId;
}

// Core asks for the judge before it turns judge failures into a paused goal, so
// a failed read must not throw: judge with the configured model instead.
async function readGoal(mastra: Mastra | undefined, threadId: string | undefined) {
  if (!mastra || !threadId) return undefined;
  try {
    return await readObjective(await resolveGoalStore(mastra), threadId);
  } catch (error) {
    console.warn('[goal judge] Could not read the goal; judging with the configured goal judge model.', error);
    return undefined;
  }
}

/**
 * Goal judge model resolver for the agent's `goal.judge` config. Resolves the
 * goal's own judge (`judgeModelId`, e.g. a Factory phase goal judged by its
 * session's model), else the configured goal judge model, through mastracode's gateway so provider
 * credentials (stored in auth storage, not just env) are injected — a bare model
 * id handed to core's default model router would fail to find the API key.
 *
 * Returns `undefined` when no judge model is configured, which keeps the goal
 * step a complete no-op (the goal mechanism requires a judge to do anything).
 *
 * `settingsPath` must be the same source `createMastraCode()` reads from so the
 * judge model and the goal budget (`goalMaxTurns`) come from one config — with a
 * custom `settingsPath` a bare `loadSettings()` here could read a different file
 * and silently turn the goal step into a no-op.
 */
export async function getGoalJudgeModel(
  { requestContext, mastra }: { requestContext: RequestContext; mastra?: Mastra },
  settingsPath?: string,
): Promise<ResolvedModel | undefined> {
  const threadId = requestContext.get(MASTRA_THREAD_ID_KEY) as string | undefined;
  const goal = await readGoal(mastra, threadId);
  const judgeModelId = goal?.judgeModelId || loadSettings(settingsPath).models.goalJudgeModel;
  if (!judgeModelId) return undefined;
  return resolveModel(judgeModelId, { remapForCodexOAuth: true, requestContext });
}

/**
 * Model for a run's `suggestNextPrompt`: the low-cost model observational memory's `'auto'`
 * picks for the session's model (such as `anthropic/claude-haiku-5-5` for a Claude session), or the
 * session's own model when its provider has none or can't be signed in to. Thinking is off: the
 * suggestion is one short line. Resolved through mastracode's gateway so stored credentials and
 * OAuth logins apply, which a bare model ID handed to core's router would miss.
 */
function getPromptSuggestionModel({ requestContext }: { requestContext: RequestContext }): ResolvedModel {
  const controller = requestContext.get('controller') as
    | Pick<AgentControllerRequestContext, 'getState' | 'threadId' | 'session'>
    | undefined;
  // After a fallback, the model that served the reply: the first one's provider may still be out of reach.
  const modelId = activeHostRouteModelIds(requestContext)?.[0] ?? requestModelRoute(requestContext, controller).modelId;
  if (!modelId) throw new Error('No model selected. Use /models to select a model first.');
  const suggestionModelId = resolveAutoOMModelId(modelId, providerId => canUseProvider(providerId, { requestContext }));
  return resolveModel(suggestionModelId, { thinkingLevel: 'off', remapForCodexOAuth: true, requestContext });
}

/** Whether runs suggest the user's next message: for all of them, or decided for each from its request context. */
export type PromptSuggestionsOption = boolean | ((args: { requestContext: RequestContext }) => boolean);

/** A run's `suggestNextPrompt`. Off, the run makes no suggestion model call at all. */
export function getSuggestNextPrompt(
  promptSuggestions: PromptSuggestionsOption | undefined,
  requestContext: RequestContext,
): PromptSuggestionsConfig | false {
  const enabled = typeof promptSuggestions === 'function' ? promptSuggestions({ requestContext }) : promptSuggestions;
  return enabled ? { model: withCredentialTenantPreparation(getPromptSuggestionModel) } : false;
}
