import { useCustomProvidersQuery } from '@mastra/react/hooks/factory';
import { useState } from 'react';

import { ProviderRowsSkeleton } from '../../provider-rows';

import { useCredentialAccess } from '../provider-credential';
import type { CredentialScope, ProviderAuthState } from '../provider-credential';
import { ProviderList } from '../provider-list';
import { CustomProviderDialog } from './custom-provider-dialog';
import { CustomProviderRow } from './custom-provider-row';
import { Txt } from '@/ds/components/Txt';

/** The custom endpoint dialog: adding one, or editing the one with this id. */
type CustomProviderDialogState = { mode: 'add' } | { mode: 'edit'; id: string };

export interface ProviderListWithCustomEndpointsProps {
  credentialScope: CredentialScope;
  auth: ProviderAuthState;
}

/** The provider list plus the custom OpenAI-compatible endpoints saved at the same scope. */
export function ProviderListWithCustomEndpoints({ credentialScope, auth }: ProviderListWithCustomEndpointsProps) {
  const customProvidersQuery = useCustomProvidersQuery();
  const [dialog, setDialog] = useState<CustomProviderDialogState>();

  const { scope, actionsDisabled } = useCredentialAccess(credentialScope, auth);
  const customProviders = (customProvidersQuery.data ?? []).filter(provider => provider.scope === scope);
  const edited = dialog?.mode === 'edit' ? customProviders.find(provider => provider.id === dialog.id) : undefined;
  // An endpoint removed while its dialog is open closes the dialog.
  const dialogOpen = dialog?.mode === 'add' || edited !== undefined;

  if (customProvidersQuery.isPending) return <ProviderRowsSkeleton />;

  return (
    <>
      <ProviderList
        credentialScope={credentialScope}
        auth={auth}
        customEndpoints={{
          empty: customProviders.length === 0,
          onAdd: () => setDialog({ mode: 'add' }),
          rows: customProviders.map(provider => (
            <CustomProviderRow
              key={provider.id}
              provider={provider}
              disabled={actionsDisabled}
              onEdit={() => setDialog({ mode: 'edit', id: provider.id })}
            />
          )),
        }}
      />
      {customProvidersQuery.error && (
        <Txt as="p" variant="caption" className="text-destructive-foreground" role="alert">
          {customProvidersQuery.error.message}
        </Txt>
      )}
      {dialogOpen && <CustomProviderDialog provider={edited} scope={scope} onClose={() => setDialog(undefined)} />}
    </>
  );
}
