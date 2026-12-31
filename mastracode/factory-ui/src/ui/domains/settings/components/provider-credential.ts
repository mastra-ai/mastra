import { credentialAccess } from '@mastra/playground-ui/domains/factory';
import type { CredentialAccess, CredentialScope } from '@mastra/playground-ui/domains/factory';

import { useOrgKeyAdminQuery } from '../../../../hooks/use-providers';
import { useFactoryAuth } from '../../../../hooks/useFactoryAuth';

export {
  CREDENTIAL_LABEL,
  CREDENTIAL_STATUS,
  ORG_SCOPE_MEMBER_REASON,
  SCOPE_AUDIENCE,
  SHARED_SOURCE,
  SIGN_IN_EXPIRED_LABEL,
  credentialAt,
  isConnectedAt,
  sharedSourceStatus,
  signInExpiredAt,
  signInRequest,
} from '@mastra/playground-ui/domains/factory';
export type { CredentialAccess, CredentialScope, ProviderCredential } from '@mastra/playground-ui/domains/factory';

/**
 * Factory's credential access, from whether sign-in is on and whether the viewer may write org-wide keys. Undefined
 * while the auth state loads. Until the providers load, the viewer counts as allowed: callers show the providers'
 * skeleton until then.
 */
export function useCredentialAccess(requested: CredentialScope): CredentialAccess | undefined {
  const authQuery = useFactoryAuth();
  const { data: orgKeyAdmin = true } = useOrgKeyAdminQuery();
  if (authQuery.isPending) return undefined;
  return credentialAccess(requested, { authEnabled: authQuery.data?.authEnabled === true, orgKeyAdmin });
}
