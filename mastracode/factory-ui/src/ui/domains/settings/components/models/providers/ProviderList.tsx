import { ProviderList as SharedProviderList } from '@mastra/playground-ui/domains/factory';
import { useState } from 'react';

import { useCustomProvidersQuery } from '../../../../../../hooks/use-custom-providers';
import { useFactoryAuth } from '../../../../../../hooks/useFactoryAuth';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useCredentialAccess } from '../../provider-credential';
import type { CredentialScope } from '../../provider-credential';
import { CustomProviderDialog } from './CustomProviderDialog';
import { CustomProviderRow } from './CustomProviderRow';
import { ProviderRowsSkeleton } from './ProviderRows';

/** The custom endpoint dialog: adding one, or editing the one with this id. */
type CustomProviderDialogState = { mode: 'add' } | { mode: 'edit'; id: string };

/** Factory's providers: the shared list plus its custom OpenAI-compatible endpoints. */
export function ProviderList({ credentialScope }: { credentialScope: CredentialScope }) {
  const authQuery = useFactoryAuth();
  const customProvidersQuery = useCustomProvidersQuery();
  const [dialog, setDialog] = useState<CustomProviderDialogState>();

  const { authEnabled, scope, actionsDisabled } = useCredentialAccess(credentialScope);
  const customProviders = (customProvidersQuery.data ?? []).filter(provider => provider.scope === scope);
  const edited = dialog?.mode === 'edit' ? customProviders.find(provider => provider.id === dialog.id) : undefined;
  // An endpoint removed while its dialog is open closes the dialog.
  const dialogOpen = dialog?.mode === 'add' || edited !== undefined;

  if (customProvidersQuery.isPending) return <ProviderRowsSkeleton />;

  return (
    <>
      <SharedProviderList
        credentialScope={credentialScope}
        auth={{ authEnabled, pending: authQuery.isPending }}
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
