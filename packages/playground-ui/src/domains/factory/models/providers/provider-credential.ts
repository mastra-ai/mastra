import type { ProviderAccountInfo, ProviderInfo } from '@mastra/client-js';

import { useOrgKeyAdminQuery } from '@mastra/react/hooks/factory';
import type { StartProviderOAuthArgs } from '@mastra/react/hooks/factory';
import type { StatusPresentation } from '@/ds/components/StatusIndicators';

export type ProviderCredential = NonNullable<ProviderInfo['userCredential']>;
export type CredentialScope = 'user' | 'org';

export const CREDENTIAL_LABEL: Record<ProviderCredential, string> = { oauth: 'Signed in', api_key: 'Key saved' };
export const SIGN_IN_EXPIRED_LABEL = 'Sign-in expired';
export const ORG_SCOPE_MEMBER_REASON = 'Only organization admins can manage org-wide credentials.';

/** Who can use a provider connected at each scope. */
export const SCOPE_AUDIENCE: Record<CredentialScope, string> = {
  user: 'Only you can use it.',
  org: 'Everyone in your organization can use it.',
};

export const SHARED_SOURCE: Partial<Record<ProviderInfo['source'], { label: string; description: string }>> = {
  env: { label: 'From env', description: 'Read from the server environment' },
  deployment: { label: 'From deployment', description: 'Provided by the deployment' },
};

export const CREDENTIAL_STATUS: Record<ProviderCredential, StatusPresentation> = {
  oauth: { label: CREDENTIAL_LABEL.oauth, tone: 'success', description: 'Signed in with a provider account' },
  api_key: { label: CREDENTIAL_LABEL.api_key, tone: 'success', description: 'An API key is saved' },
};

export const SIGN_IN_EXPIRED_STATUS: StatusPresentation = {
  label: SIGN_IN_EXPIRED_LABEL,
  tone: 'error',
  description: 'Could not renew this sign-in. Sign in again to keep using it.',
};

export function sharedSourceStatus(source: ProviderInfo['source']): StatusPresentation | undefined {
  const shared = SHARED_SOURCE[source];
  return shared && { label: shared.label, tone: 'neutral', description: shared.description };
}

/** Without auth there is one local key store, so org-scoped keys live in it too. */
function storedCredentialScope(requested: CredentialScope, authEnabled: boolean): CredentialScope {
  return requested === 'org' && authEnabled ? 'org' : 'user';
}

/** Whether the host signs users in. While pending, credential actions stay disabled. */
export interface ProviderAuthState {
  authEnabled: boolean;
  pending: boolean;
}

/** Where keys at the requested scope are stored, and whether the caller may change them. */
export function useCredentialAccess(requested: CredentialScope, auth: ProviderAuthState) {
  const orgKeyAdminQuery = useOrgKeyAdminQuery();
  const { authEnabled } = auth;
  const scope = storedCredentialScope(requested, authEnabled);
  const readOnly = scope === 'org' && orgKeyAdminQuery.data === false;
  return {
    authEnabled,
    scope,
    requestScope: authEnabled ? scope : undefined,
    readOnly,
    actionsDisabled: auth.pending || readOnly,
    memberReason: readOnly ? ORG_SCOPE_MEMBER_REASON : undefined,
  };
}

/** The credential saved at exactly this scope. Deployment env keys belong to neither scope. */
export function credentialAt(provider: ProviderInfo, scope: CredentialScope): ProviderCredential | undefined {
  if (scope === 'org') {
    if (provider.orgCredential) return provider.orgCredential;
    if (provider.source === 'oauth-org') return 'oauth';
    if (provider.source === 'stored-org') return 'api_key';
    return undefined;
  }
  if (provider.userCredential) return provider.userCredential;
  if (provider.source === 'oauth' || provider.source === 'oauth-user') return 'oauth';
  if (provider.source === 'stored' || provider.source === 'stored-user') return 'api_key';
  return undefined;
}

/** The sign-in at this scope expired and could not be renewed, so requests fail until the user signs in again. */
export function signInExpiredAt(provider: ProviderInfo, scope: CredentialScope): boolean {
  return (scope === 'org' ? provider.orgCredentialExpired : provider.userCredentialExpired) === true;
}

export function isConnectedAt(provider: ProviderInfo, scope: CredentialScope): boolean {
  return credentialAt(provider, scope) !== undefined || SHARED_SOURCE[provider.source] !== undefined;
}

/** The subscriptions signed in at exactly this scope, in sign-in order. */
export function accountsAt(provider: ProviderInfo, scope: CredentialScope): ProviderAccountInfo[] {
  return (provider.accounts ?? []).filter(account => (account.scope ?? 'user') === scope);
}

/** Providers that report no account name get a positional one. */
export function accountLabel(account: ProviderAccountInfo, index: number): string {
  return account.label ?? `Account ${index + 1}`;
}

/** Whose subscription it is, when the account's name doesn't already say. */
export function accountOwnerDetail(account: ProviderAccountInfo, label: string): string | undefined {
  return account.owner && !label.includes(account.owner) ? account.owner : undefined;
}

/** A provider's only account, under the provider's name: its name, and whose it is when the name doesn't say. */
export function soleAccountDetail(account: ProviderAccountInfo): string[] {
  if (!account.label) return account.owner ? [account.owner] : [];
  const owner = accountOwnerDetail(account, account.label);
  return owner ? [account.label, owner] : [account.label];
}

/** Which subscription a sign-in is for: one more beside the held ones, or one of them again. */
export type SignInTarget = { addAccount: true } | { accountId: string };

export function signInRequest(
  provider: ProviderInfo,
  scope: CredentialScope | undefined,
  target?: SignInTarget,
): StartProviderOAuthArgs {
  const modes = provider.oauth?.modes ?? [];
  return { provider: provider.provider, mode: modes.length === 1 ? modes[0] : undefined, scope, ...target };
}
