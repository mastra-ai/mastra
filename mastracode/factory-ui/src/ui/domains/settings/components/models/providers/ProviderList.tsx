import {
  ProviderListError,
  ProviderListSkeleton,
  ProviderListWithCustomEndpoints,
  credentialAccess,
} from '@mastra/playground-ui/domains/factory';

import { useProviderListWithCustomEndpoints } from '../../../../../../hooks/use-custom-providers';
import { useFactoryAuth } from '../../../../../../hooks/useFactoryAuth';
import { MastraGatewayBilling } from '../../../../workspaces/components/MastraGatewayBilling';
import { MastraGatewayCreditsNotice } from '../../../../workspaces/components/MastraGatewayCreditsNotice';
import type { CredentialScope } from '../../provider-credential';

/** Factory's providers: the shared list plus its custom OpenAI-compatible endpoints. */
export function ProviderList({ credentialScope }: { credentialScope: CredentialScope }) {
  const authQuery = useFactoryAuth();
  const list = useProviderListWithCustomEndpoints();
  const authEnabled = authQuery.data?.authEnabled === true;
  const access = list.data && credentialAccess(credentialScope, { authEnabled, orgKeyAdmin: list.data.orgKeyAdmin });
  if (list.isPending || authQuery.isPending) {
    return <ProviderListSkeleton shared={authEnabled && credentialScope === 'org'} />;
  }
  if (!list.data || !access) return <ProviderListError error={list.error} onRetry={list.retry} />;

  return (
    <ProviderListWithCustomEndpoints
      providers={list.data.providers}
      customProviders={list.data.customProviders}
      access={access}
      actions={list.actions}
      customProviderActions={list.customProviderActions}
      gatewayNotice={<MastraGatewayCreditsNotice />}
      gatewayBilling={<MastraGatewayBilling />}
    />
  );
}
