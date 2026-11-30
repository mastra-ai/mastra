import { useCredentialAccess as useSharedCredentialAccess } from '@mastra/playground-ui/domains/factory';
import type { CredentialScope } from '@mastra/playground-ui/domains/factory';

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
export type { CredentialScope, ProviderCredential } from '@mastra/playground-ui/domains/factory';

/** Factory's credential access, reading whether sign-in is on from its auth state. */
export function useCredentialAccess(requested: CredentialScope) {
  const authQuery = useFactoryAuth();
  return useSharedCredentialAccess(requested, {
    authEnabled: authQuery.data?.authEnabled === true,
    pending: authQuery.isPending,
  });
}
