import {
  ProviderList as SharedProviderList,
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

  if (list.isPending || authQuery.isPending) {
    return <SharedProviderList.Skeleton shared={authEnabled && credentialScope === 'org'} />;
  }
  if (!list.data) return <SharedProviderList.Error error={list.error} onRetry={list.retry} />;

  return (
    <ProviderListWithCustomEndpoints
      providers={list.data.providers}
      customProviders={list.data.customProviders}
      access={credentialAccess(credentialScope, { authEnabled, orgKeyAdmin: list.data.orgKeyAdmin })}
      actions={list.actions}
      customProviderActions={list.customProviderActions}
      gatewayNotice={<MastraGatewayCreditsNotice />}
      gatewayBilling={<MastraGatewayBilling />}
    />
  );
}
