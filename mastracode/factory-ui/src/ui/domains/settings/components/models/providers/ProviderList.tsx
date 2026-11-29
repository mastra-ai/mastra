import { ProviderListWithCustomEndpoints } from '@mastra/playground-ui/domains/factory';

import { useFactoryAuth } from '../../../../../../hooks/useFactoryAuth';
import { useCredentialAccess } from '../../provider-credential';
import type { CredentialScope } from '../../provider-credential';

/** Factory's providers: the shared list plus its custom OpenAI-compatible endpoints. */
export function ProviderList({ credentialScope }: { credentialScope: CredentialScope }) {
  const authQuery = useFactoryAuth();
  const { authEnabled } = useCredentialAccess(credentialScope);
  return (
    <ProviderListWithCustomEndpoints
      credentialScope={credentialScope}
      auth={{ authEnabled, pending: authQuery.isPending }}
    />
  );
}
