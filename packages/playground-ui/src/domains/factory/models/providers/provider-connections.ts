import type { ProviderInfo } from '@mastra/client-js';
import type { ProviderConnection } from './connected-provider-row';
import {
  CREDENTIAL_STATUS,
  SIGN_IN_EXPIRED_STATUS,
  credentialAt,
  sharedSourceStatus,
  signInExpiredAt,
} from './provider-credential';
import type { CredentialScope } from './provider-credential';

function providerConnection(provider: ProviderInfo, scope: CredentialScope): ProviderConnection | undefined {
  const credential = credentialAt(provider, scope);
  if (credential) {
    const signInExpired = signInExpiredAt(provider, scope);
    const status = signInExpired ? SIGN_IN_EXPIRED_STATUS : CREDENTIAL_STATUS[credential];
    return { provider, status, credential, signInExpired };
  }
  const sharedStatus = sharedSourceStatus(provider.source);
  return sharedStatus && { provider, status: sharedStatus, credential: undefined, signInExpired: false };
}

export function connectedProviders(providers: ProviderInfo[], scope: CredentialScope): ProviderConnection[] {
  return providers
    .flatMap(provider => providerConnection(provider, scope) ?? [])
    .toSorted((left, right) => left.provider.provider.localeCompare(right.provider.provider));
}

/** How many rows a provider list shows at a scope: its connected providers and `customRows` custom endpoints. */
export function providerListRowCount(providers: ProviderInfo[], scope: CredentialScope, customRows = 0): number {
  return (
    connectedProviders(
      providers.filter(provider => !provider.custom),
      scope,
    ).length + customRows
  );
}
