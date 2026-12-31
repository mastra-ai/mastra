import type {
  ArtifactListing,
  CustomProviderHeaderBody,
  CustomProviderModelsResult,
  CustomProviderModelTestResult,
  ChangeRequestProvider,
  CheckCustomProviderBody,
  CustomProviderCheckFailedResponse,
  CustomProviderCheckFailure,
  CustomProviderCheckResponse,
  CustomProviderInfo,
  CustomProvidersResponse,
  SaveCustomProviderBody,
  ModelCatalogEntry,
  ProviderAccountInfo,
  ProviderInfo,
  DirectoryListing,
  LiveSessionResponse,
  MastraGatewayCredits,
  ModelPackSet,
  ModelSelectionRequest,
  OAuthCompleteResponse,
  OAuthPollResponse,
  OAuthStartResponse,
  PersonalModelDefaultsResponse,
  ProvidersResponse,
  PullRequestSubscription,
  SaveProviderKeyResponse,
  SessionModelCatalog,
  SessionModelResponse,
  SessionModelTarget,
  SettingsModelCatalog,
  TranscribeResponse,
  VoiceSettingsResponse,
  WorkspaceChangePatches,
  WorkspaceChanges,
  WorkspaceChangesRepository,
  WorkspaceChangesScope,
  WorkspaceChangeStatus,
  WorkspaceFile,
  WorkspaceFileIndex,
  WorkspacePatchOmission,
  WorkspaceRenderedListing,
  WorkspaceTreeEntry,
  WorkspaceTreeListing,
  WorkspaceUnavailableReason,
} from '@internal/factory-contract';
import type { ClientOptions } from '../types';

import { BaseResource } from './base';
import { toFactoryRequestError } from './factory';

export type {
  ArtifactListing,
  CustomProviderHeaderBody,
  CustomProviderModelsResult,
  CustomProviderModelTestResult,
  CheckCustomProviderBody,
  CustomProviderCheckFailedResponse,
  CustomProviderCheckFailure,
  CustomProviderCheckResponse,
  CustomProviderInfo,
  CustomProvidersResponse,
  SaveCustomProviderBody,
  ModelCatalogEntry,
  ModelPackSet,
  ModelSelectionRequest,
  ProviderAccountInfo,
  ProviderInfo,
  DirectoryListing,
  LiveSessionResponse,
  MastraGatewayCredits,
  OAuthCompleteResponse,
  OAuthPollResponse,
  OAuthStartResponse,
  PersonalModelDefaultsResponse,
  ProvidersResponse,
  SaveProviderKeyResponse,
  SessionModelCatalog,
  SessionModelResponse,
  SessionModelTarget,
  SettingsModelCatalog,
  TranscribeResponse,
  VoiceSettingsResponse,
  WorkspaceChangePatches,
  WorkspaceChanges,
  WorkspaceChangesRepository,
  WorkspaceChangesScope,
  WorkspaceChangeStatus,
  WorkspaceFile,
  WorkspaceFileIndex,
  WorkspacePatchOmission,
  WorkspaceRenderedListing,
  WorkspaceTreeEntry,
  WorkspaceTreeListing,
  WorkspaceUnavailableReason,
};

export interface FactoryWebOptions {
  /** Where the host serves Factory's config, voice and workspace routes. Defaults to Factory's own `/web`. */
  webBasePath?: string;
}

export type CredentialWriteScope = 'user' | 'org';

/** Settings catalogs read a scope or a Factory project; a session catalog reads the session. */
export type ModelCatalogTarget = { scope: CredentialWriteScope } | { factoryProjectId: string } | Record<string, never>;

interface Read {
  signal?: AbortSignal;
}

/** The thread whose followed pull or merge requests to read; the provider picks the route. */
export interface PullRequestSubscriptionsTarget {
  sessionId: string;
  threadId: string;
  provider: ChangeRequestProvider;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPullRequestSubscription(value: unknown): value is PullRequestSubscription {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.repoFullName === 'string' &&
    typeof value.pullRequestNumber === 'number' &&
    Number.isInteger(value.pullRequestNumber) &&
    value.pullRequestNumber > 0 &&
    (value.status === 'open' || value.status === 'closed' || value.status === 'merged') &&
    (value.updatedAt === undefined || typeof value.updatedAt === 'string') &&
    typeof value.url === 'string'
  );
}

const provider = (id: string) => `/config/providers/${encodeURIComponent(id)}`;
const scoped = (scope: CredentialWriteScope | undefined) => (scope ? `?scope=${scope}` : '');
const forFactory = (factoryProjectId: string | undefined) =>
  factoryProjectId ? `?factoryId=${encodeURIComponent(factoryProjectId)}` : '';

/**
 * The routes a Factory session reads outside Factory's own `/web/factory` prefix: model config, provider
 * credentials, voice and the session workspace. Every host serves them under its own `webBasePath`.
 */
export class FactoryWeb extends BaseResource {
  constructor(options: ClientOptions, { webBasePath = '/web' }: FactoryWebOptions = {}) {
    // React Query owns retries; one attempt per call keeps failures visible to it.
    super({ ...options, apiPrefix: webBasePath, retries: options.retries ?? 0 });
  }

  public override async request<T>(...args: Parameters<BaseResource['request']>): Promise<T> {
    try {
      return await super.request<T>(...args);
    } catch (error) {
      throw toFactoryRequestError(error);
    }
  }

  // Model config

  defaultModel({ signal }: Read = {}) {
    return this.request<PersonalModelDefaultsResponse>('/config/default-model', { signal });
  }

  setDefaultModel(modelId: string) {
    return this.request<{ ok: true; modelId: string }>('/config/default-model', { method: 'PUT', body: { modelId } });
  }

  setModelPacks(set: ModelPackSet) {
    return this.request<PersonalModelDefaultsResponse>('/config/model-packs', { method: 'PUT', body: set });
  }

  models(target: ModelCatalogTarget = {}, { signal }: Read = {}) {
    const query =
      'scope' in target
        ? `?scope=${target.scope}`
        : 'factoryProjectId' in target
          ? forFactory(target.factoryProjectId)
          : '';
    return this.request<SettingsModelCatalog>(`/config/models${query}`, { signal });
  }

  sessionModels(target: SessionModelTarget, { signal }: Read = {}) {
    const query = new URLSearchParams({
      sessionId: target.sessionId,
      resourceId: target.resourceId,
      threadId: target.threadId,
    });
    return this.request<SessionModelCatalog>(`/config/models?${query}`, { signal });
  }

  setSessionModel(target: SessionModelTarget, selection: ModelSelectionRequest) {
    return this.request<SessionModelResponse>('/config/session-model', {
      method: 'PUT',
      body: { ...target, selection },
    });
  }

  // Provider credentials

  providers({ signal }: Read = {}) {
    return this.request<ProvidersResponse>('/config/providers', { signal });
  }

  saveProviderKey(id: string, body: { key: string; envVar?: string; scope?: CredentialWriteScope }) {
    return this.request<SaveProviderKeyResponse>(`${provider(id)}/key`, { method: 'PUT', body });
  }

  removeProviderKey(id: string, scope?: CredentialWriteScope) {
    return this.request<SaveProviderKeyResponse>(`${provider(id)}/key${scoped(scope)}`, { method: 'DELETE' });
  }

  connectProvider(id: string, scope?: CredentialWriteScope) {
    return this.request<SaveProviderKeyResponse>(`${provider(id)}/connect`, { method: 'POST', body: { scope } });
  }

  /** The credits behind the gateway key a Factory's runs use, or the caller's when no Factory is given. */
  providerCredits(id: string, { signal, factoryProjectId }: Read & { factoryProjectId?: string } = {}) {
    return this.request<MastraGatewayCredits>(`${provider(id)}/credits${forFactory(factoryProjectId)}`, { signal });
  }

  /**
   * Starts a sign-in. `addAccount` signs in one more subscription beside the
   * ones already held; `accountId` signs in again to that subscription.
   * Completion can land elsewhere: a subscription already held under another
   * account renews that one and reports `alreadySignedIn`, and one whose
   * `accountId` was removed meanwhile is added as a new account.
   */
  startProviderOAuth(
    id: string,
    body: { mode?: string; scope?: CredentialWriteScope; addAccount?: true; accountId?: string } = {},
  ) {
    return this.request<OAuthStartResponse>(`${provider(id)}/oauth/start`, { method: 'POST', body });
  }

  completeProviderOAuth(id: string, body: { sessionId: string; code: string }) {
    return this.request<OAuthCompleteResponse>(`${provider(id)}/oauth/complete`, { method: 'POST', body });
  }

  pollProviderOAuth(id: string, sessionId: string) {
    return this.request<OAuthPollResponse>(`${provider(id)}/oauth/poll`, { method: 'POST', body: { sessionId } });
  }

  cancelProviderOAuth(id: string, sessionId: string) {
    return this.request<{ ok: true }>(`${provider(id)}/oauth/session/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
    });
  }

  signOutProviderOAuth(id: string, scope?: CredentialWriteScope) {
    return this.request<{ ok: true }>(`${provider(id)}/oauth${scoped(scope)}`, { method: 'DELETE' });
  }

  /** Signs out one subscription and keeps the provider's other ones. */
  removeProviderAccount(id: string, accountId: string, scope?: CredentialWriteScope) {
    return this.request<{ ok: true }>(
      `${provider(id)}/oauth/accounts/${encodeURIComponent(accountId)}${scoped(scope)}`,
      { method: 'DELETE' },
    );
  }

  /** Names one subscription. */
  renameProviderAccount(id: string, accountId: string, label: string, scope?: CredentialWriteScope) {
    return this.request<{ ok: true }>(
      `${provider(id)}/oauth/accounts/${encodeURIComponent(accountId)}${scoped(scope)}`,
      { method: 'PATCH', body: { label } },
    );
  }

  // Custom OpenAI-compatible endpoints

  customProviders({ signal }: Read = {}) {
    return this.request<CustomProvidersResponse>('/config/custom-providers', { signal });
  }

  /** Refuses with a 422 `custom_endpoint_check_failed` when `check` is set and the connection test fails. */
  saveCustomProvider(body: SaveCustomProviderBody) {
    return this.request<{ ok: true; provider: CustomProviderInfo }>('/config/custom-providers', {
      method: 'POST',
      body,
    });
  }

  checkCustomProvider(body: CheckCustomProviderBody) {
    return this.request<CustomProviderCheckResponse>('/config/custom-providers/check', { method: 'POST', body });
  }

  removeCustomProvider(id: string, scope: CredentialWriteScope) {
    return this.request<{ ok: true }>(`/config/custom-providers/${encodeURIComponent(id)}${scoped(scope)}`, {
      method: 'DELETE',
    });
  }

  // Voice

  voiceSettings(factoryProjectId: string, { signal }: Read = {}) {
    return this.request<VoiceSettingsResponse>(`/voice/settings${forFactory(factoryProjectId)}`, { signal });
  }

  setVoiceSettings(factoryProjectId: string, choice: { provider: string; model: string } | { provider: null }) {
    return this.request<VoiceSettingsResponse>('/voice/settings', {
      method: 'PUT',
      body: { factoryId: factoryProjectId, ...choice },
    });
  }

  transcribe(clip: Blob, factoryProjectId?: string) {
    return this.request<TranscribeResponse>(`/voice/transcribe${forFactory(factoryProjectId)}`, {
      method: 'POST',
      body: clip,
    });
  }

  liveVoiceSession(factoryProjectId?: string) {
    return this.request<LiveSessionResponse>(`/voice/live-session${forFactory(factoryProjectId)}`, {
      method: 'POST',
    });
  }

  // Workspace

  directory(path: string | undefined, { signal }: Read = {}) {
    return this.request<DirectoryListing>(path ? `/fs/list?${new URLSearchParams({ path })}` : '/fs/list', {
      signal,
    });
  }

  artifacts(path: string, { signal }: Read = {}) {
    return this.request<ArtifactListing>(`/artifacts/list?${new URLSearchParams({ path })}`, { signal });
  }

  workspaceRendered(workspacePath: string, root: string, { signal }: Read = {}) {
    return this.request<WorkspaceRenderedListing>(
      `/workspace/rendered/list?${new URLSearchParams({ workspacePath, root })}`,
      { signal },
    );
  }

  workspaceTree(workspacePath: string, path: string, { signal }: Read = {}) {
    return this.request<WorkspaceTreeListing>(`/workspace/tree?${new URLSearchParams({ workspacePath, path })}`, {
      signal,
    });
  }

  workspaceFiles(workspacePath: string, { signal }: Read = {}) {
    return this.request<WorkspaceFileIndex>(`/workspace/files?${new URLSearchParams({ workspacePath })}`, {
      signal,
    });
  }

  workspaceFile(workspacePath: string, path: string, { signal }: Read = {}) {
    return this.request<WorkspaceFile>(`/workspace/file?${new URLSearchParams({ workspacePath, path })}`, {
      signal,
    });
  }

  workspaceChanges(workspacePath: string, { signal }: Read = {}) {
    return this.request<WorkspaceChanges>(`/workspace/changes?${new URLSearchParams({ workspacePath })}`, {
      signal,
    });
  }

  workspacePatches(workspacePath: string, scope: WorkspaceChangesScope, { signal }: Read = {}) {
    return this.request<WorkspaceChangePatches>(
      `/workspace/changes/patches?${new URLSearchParams({ workspacePath, scope })}`,
      { signal },
    );
  }

  // Change requests

  /**
   * The pull or merge requests a session's thread follows. GitHub and GitLab serve the same shape
   * from their own routes. A row this client can't read is dropped, so one bad row hides no other.
   */
  async pullRequestSubscriptions(
    { sessionId, threadId, provider }: PullRequestSubscriptionsTarget,
    { signal }: Read = {},
  ): Promise<PullRequestSubscription[]> {
    const body = await this.request<unknown>(
      `/${provider}/subscriptions?${new URLSearchParams({ sessionId, threadId })}`,
      { signal },
    );
    if (!isRecord(body) || !Array.isArray(body.subscriptions)) {
      throw new Error('Pull request subscriptions returned an invalid response.');
    }
    return body.subscriptions.filter(isPullRequestSubscription);
  }
}
