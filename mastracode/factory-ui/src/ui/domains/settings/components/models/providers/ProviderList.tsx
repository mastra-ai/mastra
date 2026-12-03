import { ProviderListWithCustomEndpoints } from '@mastra/playground-ui/domains/factory';

import { useFactoryAuth } from '../../../../../../hooks/useFactoryAuth';
import { useCustomProviderActions, useCustomProvidersQuery } from '../../../../../../hooks/use-custom-providers';
import { useProviderCredentialActions, useProvidersQuery } from '../../../../../../hooks/use-providers';
import { MastraGatewayBilling } from '../../../../workspaces/components/MastraGatewayBilling';
import { MastraGatewayCreditsNotice } from '../../../../workspaces/components/MastraGatewayCreditsNotice';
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
  const access = useCredentialAccess(credentialScope);
  const providersQuery = useProvidersQuery();
  const customProvidersQuery = useCustomProvidersQuery();
  const actions = useProviderCredentialActions();
  const customProviderActions = useCustomProviderActions();

  if (providersQuery.data && customProvidersQuery.data && access) {
    return (
      <ProviderListWithCustomEndpoints
        providers={providersQuery.data}
        customProviders={customProvidersQuery.data}
        access={access}
        actions={actions}
        customProviderActions={customProviderActions}
        gatewayNotice={<MastraGatewayCreditsNotice />}
        gatewayBilling={<MastraGatewayBilling />}
      />
    );
  }

  const error = providersQuery.error ?? customProvidersQuery.error;
  if (error) {
    return (
      <SharedProviderList.Error
        error={error}
        onRetry={() => {
          if (providersQuery.isError) void providersQuery.refetch();
          if (customProvidersQuery.isError) void customProvidersQuery.refetch();
        }}
      />
    );
  }

  return <SharedProviderList.Skeleton shared={access?.requestScope === 'org'} />;
}
