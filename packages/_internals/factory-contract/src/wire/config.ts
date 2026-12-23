import type { ModelReasoningOption } from '@mastra/core/llm';
import type { ThinkingLevelSetting } from '@mastra/core/llm/reasoning';
import type { ModelPackSet, ResolvedModelSelection } from '../model-packs.js';
import type {
  CredentialScope as StoredCredentialScope,
  LoginSessionKind,
  CustomProviderAuthScheme,
  CustomProviderLastCheck,
  CustomProviderCheckFailure,
  CustomProviderModelTestResult,
  CustomProviderModelsResult,
} from './config-leaves.js';

/**
 * Server-side configuration routes for the web app.
 *
 * The browser has no access to the credential store or the model catalog, so
 * the web settings panel asks the server — which owns both — to list providers
 * and manage API keys. This mirrors the TUI's `/api-keys` command, exposing the
 * same `AuthStorage`-backed key management over HTTP.
 *
 * Keys are never returned to the client; only their presence and source.
 */

/**
 * Where a provider's active credential comes from, as seen by the caller.
 * Local mode reports `oauth`/`stored` (server-global `auth.json`); tenant mode
 * reports the scoped variants (`oauth-user`/`stored-user`/`stored-org`).
 * `deployment` (tenant mode) marks a provider the operator opted in to run on
 * the server process's own credentials (e.g. Amazon Bedrock's AWS chain).
 */
export type ProviderCredentialSource =
  | 'deployment'
  | 'oauth'
  | 'stored'
  | 'env'
  | 'none'
  | 'oauth-user'
  | 'oauth-org'
  | 'stored-user'
  | 'stored-org';

/** How many subscriptions a provider can hold at one scope: a user's own, or the org's. */
export const MAX_OAUTH_ACCOUNTS_PER_PROVIDER = 10;

/** One subscription signed in for a provider. Never carries its tokens. */
export interface ProviderAccountInfo {
  id: string;
  /** The account's name: who it belongs to unless someone renamed it. */
  label?: string;
  /** Who the subscription belongs to (an email, or a GitHub login), when the provider tells us. */
  owner?: string;
  /** Tenant mode: whose subscription it is. */
  scope?: StoredCredentialScope;
  /** Tenant mode: its sign-in could not be renewed and must be redone. */
  expired?: true;
}

/** A model provider with the current source of its credentials. */
export interface ProviderInfo {
  provider: string;
  /** Env var the provider's key is read from, if any. */
  envVar?: string;
  /** Where the active credential comes from. */
  source: ProviderCredentialSource;
  /**
   * Tenant mode: whether an org-wide API key exists for this provider, even
   * when the caller's personal credential shadows it. Lets the UI tell
   * "shared with the org" apart from "only works for me".
   */
  orgKey?: boolean;
  /**
   * Tenant mode: the caller's personal credential for this provider, if any.
   * Reported independently of `source` so the UI can manage each scope even
   * when one shadows the other.
   */
  userCredential?: 'oauth' | 'api_key';
  /** Tenant mode: none of the caller's personal subscriptions can renew its sign-in, so requests fail until one is redone. */
  userCredentialExpired?: true;
  /** Tenant mode: the shared org credential for this provider, if any. */
  orgCredential?: 'oauth' | 'api_key';
  /** Tenant mode: none of the org's subscriptions can renew its sign-in, so requests fail until one is redone. */
  orgCredentialExpired?: true;
  /** Web OAuth sign-in capability, when the provider supports it. */
  oauth?: { supported: true; modes: LoginSessionKind[] };
  /**
   * The provider's signed-in subscriptions in sign-in order: in tenant mode the caller's, then the org's.
   * A request rotates through one scope's subscriptions only, starting where the last request ended.
   */
  accounts?: ProviderAccountInfo[];
  /** The provider is a stored custom OpenAI-compatible endpoint. */
  custom?: true;
  /** Tenant mode: Factory can mint this provider's key with the caller's Mastra account (the Mastra Gateway). */
  connectWithMastraAccount?: true;
  /**
   * Tenant mode: the server has its own key for this provider (the Mastra Gateway), which serves
   * any scope that has no stored credential. Reported apart from `source`, which names only the
   * credential that wins for the caller.
   */
  serverKey?: true;
}

/** A saved custom header as the client sees it. */
export interface CustomProviderHeaderInfo {
  name: string;
  secret: boolean;
  /** Present only for headers that are not secret. */
  value?: string;
}

/** A user-defined OpenAI-compatible provider, with key presence (never the key). */
export interface CustomProviderInfo {
  id: string;
  name: string;
  url: string;
  hasApiKey: boolean;
  authScheme: CustomProviderAuthScheme;
  headers: CustomProviderHeaderInfo[];
  models: string[];
  /** Saved for the caller (`user`) or for their organization (`org`), like a provider key. */
  scope: StoredCredentialScope;
  /** Why this server refuses to call the endpoint. Its models are not offered until the URL is fixed. */
  urlProblem?: string;
  /**
   * The last connection test, cleared when the URL, key, auth scheme or headers
   * change. It records the connection test only, never a test message.
   */
  lastCheck?: CustomProviderLastCheck;
}

/** The response of `POST /web/config/custom-providers/check`. A failing check is data here, not an HTTP error. */
export interface CustomProviderCheckResponse {
  ok: true;
  check: { models: CustomProviderModelsResult; reply?: CustomProviderModelTestResult };
  /** Present when a saved row was checked and its `lastCheck` was recorded. */
  provider?: CustomProviderInfo;
}

/** The 422 body of a save with `check: true` whose connection test failed. Nothing is written. */
export interface CustomProviderCheckFailedResponse {
  error: 'custom_endpoint_check_failed';
  message: string;
  failure: CustomProviderCheckFailure;
}

export interface CustomProvidersResponse {
  providers: CustomProviderInfo[];
}

/**
 * A custom header as a save or check request sends it. Without `value` the server keeps the saved value of
 * that name; an empty string is refused. Without `secret` a saved header keeps its flag and a new one is secret.
 */
export interface CustomProviderHeaderBody {
  name: string;
  value?: string;
  secret?: boolean;
}

/** The connection settings a save and a check both send. */
interface CustomProviderConnectionBody {
  url: string;
  apiKey?: string;
  authScheme?: CustomProviderInfo['authScheme'];
  /** The full list. Omitted on an edit keeps the saved list. */
  headers?: CustomProviderHeaderBody[];
}

export interface SaveCustomProviderBody extends CustomProviderConnectionBody {
  name: string;
  models: string[];
  /** When editing, the id of the provider being replaced. */
  previousId?: string;
  /** Where to save it: the caller's own providers (the default) or their organization's. */
  scope?: CustomProviderInfo['scope'];
  /** Run the connection test first and refuse to save when it fails (422 `custom_endpoint_check_failed`). */
  check?: boolean;
}

/**
 * `POST /config/custom-providers/check`. With `url` the draft is checked, reusing the saved secrets of
 * `previousId` on the same origin. With only `previousId` the saved row is checked as stored and its
 * `lastCheck` is recorded.
 */
export type CheckCustomProviderBody = {
  scope?: CustomProviderInfo['scope'];
  /** Also send the test message to this model. */
  model?: string;
} & ((CustomProviderConnectionBody & { previousId?: string }) | { previousId: string; url?: undefined });

export type ModelCredentialHolder = 'personal' | 'organization' | 'deployment';

/** A model the caller can pick or switch to. */
export interface ModelCatalogEntry {
  id: string;
  provider: string;
  modelName: string;
  releaseDate?: string;
  /** Still served, but due to be retired: pickers list it only while it's the picked one. */
  deprecated?: true;
  hasApiKey: true;
  reasoningOptions?: ModelReasoningOption[];
  credentialLabel?: string;
  credentialHolder?: ModelCredentialHolder;
}

// Mirrors the TUI `/om` command. Settings are persisted per organization and
// user in the Factory app database, then loaded into request context for each
// invocation without copying them into mutable session state.

export interface OMRoleConfigInfo {
  model: 'auto' | string;
  effectiveModelId: string;
  effectiveModelSource: 'explicit' | 'live-session' | 'configured-default';
  providerStatus: 'available' | 'unavailable';
}

/** Persisted intent plus the concrete models the current Factory configuration resolves. */
export interface OMConfigInfo {
  observer: OMRoleConfigInfo;
  reflector: OMRoleConfigInfo;
  /** @deprecated Use `observer.effectiveModelId`. */
  observerModelId: string;
  /** @deprecated Use `reflector.effectiveModelId`. */
  reflectorModelId: string;
  observationThreshold: number;
  reflectionThreshold: number;
  observeAttachments: 'auto' | boolean;
}

export interface ProviderOMDefaultsResponse {
  ok: true;
  config: OMConfigInfo;
}

export interface PersonalModelDefaultsResponse extends ModelPackSet {
  modelId: string | null;
  thinkingLevel: ThinkingLevelSetting | null;
}

export interface SessionModelPackSelection extends ModelPackSet {
  modelSelection: ResolvedModelSelection;
}

export interface SessionModelPolicy extends SessionModelPackSelection {
  modelScope: 'factory' | 'user';
  defaultModelId: string | null;
  personalThinkingLevel: ThinkingLevelSetting | null;
  models: ModelCatalogEntry[];
}

export interface ProvidersResponse {
  providers: ProviderInfo[];
  /** Tenant mode: whether the caller may write org-wide keys. Absent locally. */
  orgKeyAdmin?: boolean;
}

export interface SaveProviderKeyResponse {
  ok: true;
  provider?: ProviderInfo;
}

export interface OAuthStartResponse {
  sessionId: string;
  kind: 'paste-code' | 'device-code';
  url: string;
  userCode?: string;
  instructions: string;
  expiresAt: number;
  nextPollMs?: number;
}

/**
 * A finished sign-in. `alreadySignedIn`: the subscription was already held, so
 * that account took the fresh sign-in and nothing was added; `label` names it.
 */
export interface OAuthCompleteResponse {
  status: 'complete';
  alreadySignedIn?: { label?: string };
}

export type OAuthPollResponse =
  | { status: 'pending'; nextPollMs: number }
  | OAuthCompleteResponse
  | { status: 'failed'; error: string };

/** `GET /web/config/models` for a scope or Factory project. */
export interface SettingsModelCatalog {
  models: ModelCatalogEntry[];
  /** null when no key in this scope can run the built-in start model */
  fallbackModelId?: string | null;
}

/** `GET /web/config/models` for a running session: its models plus the session's model policy. */
export interface SessionModelCatalog extends Partial<Omit<SessionModelPolicy, 'models'>> {
  models: ModelCatalogEntry[];
}

export interface SessionModelTarget {
  resourceId: string;
  threadId: string;
  sessionId: string;
}

export interface SessionModelResponse {
  modelSelection: ResolvedModelSelection;
}
