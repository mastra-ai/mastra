import {
  ProviderListError,
  ProviderListSkeleton,
  ProviderListWithCustomEndpoints,
  credentialAccess,
  providerListRowCount,
} from '@mastra/playground-ui/domains/factory';
import { useLastKnown } from '@mastra/playground-ui/hooks/use-last-known';

import { useApiConfig } from '../../../../../../api/config';
import { useProviderListWithCustomEndpoints } from '../../../../../../hooks/use-custom-providers';
import { useFactoryAuth } from '../../../../../../hooks/useFactoryAuth';
import { MastraGatewayBilling } from '../../../../workspaces/components/MastraGatewayBilling';
import { MastraGatewayCreditsNotice } from '../../../../workspaces/components/MastraGatewayCreditsNotice';
import type { CredentialScope } from '../../provider-credential';

const isRowCount = (stored: unknown): stored is number => Number.isInteger(stored) && (stored as number) >= 0;

/** Factory's providers: the shared list plus its custom OpenAI-compatible endpoints. */
export function ProviderList({ credentialScope }: { credentialScope: CredentialScope }) {
  const { baseUrl } = useApiConfig();
  const authQuery = useFactoryAuth();
  const list = useProviderListWithCustomEndpoints();
  const authEnabled = authQuery.data?.authEnabled === true;
  const access = list.data && credentialAccess(credentialScope, { authEnabled, orgKeyAdmin: list.data.orgKeyAdmin });
  // The rows the list held last time, so the list loads at its own height.
  const rows = useLastKnown(
    `factory:${baseUrl}:providers:${credentialScope}:rows`,
    list.data && access && !authQuery.isPending
      ? providerListRowCount(list.data.providers, access.scope, list.data.customProviders.length)
      : undefined,
    isRowCount,
  );

  if (list.isPending || authQuery.isPending) {
    return <ProviderListSkeleton shared={authEnabled && credentialScope === 'org'} rows={rows ?? 1} />;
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
