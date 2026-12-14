import type { CustomProviderInfo } from '@mastra/client-js';
import { useState } from 'react';

import type { CustomProviderActions } from '../provider-actions';
import { ProviderList } from '../provider-list';
import type { ProviderListProps } from '../provider-list';
import { CustomProviderDialog } from './custom-provider-dialog';
import { CustomProviderRow } from './custom-provider-row';

/** The custom endpoint dialog: adding one, or editing the one with this id. */
type CustomProviderDialogState = { mode: 'add' } | { mode: 'edit'; id: string };

export interface ProviderListWithCustomEndpointsProps extends Omit<ProviderListProps, 'customEndpoints'> {
  /** The custom endpoints read (`useCustomProvidersQuery`); the list shows those saved at its scope. */
  customProviders: CustomProviderInfo[];
  customProviderActions: CustomProviderActions;
}

/**
 * The provider list plus the custom OpenAI-compatible endpoints saved at the same scope. The host reads both and
 * shows `ProviderList.Skeleton` or `ProviderList.Error` until they are in.
 */
export function ProviderListWithCustomEndpoints({
  customProviders: allCustomProviders,
  customProviderActions,
  ...listProps
}: ProviderListWithCustomEndpointsProps) {
  const [dialog, setDialog] = useState<CustomProviderDialogState>();

  const { scope, readOnly } = listProps.access;
  const customProviders = allCustomProviders.filter(provider => provider.scope === scope);
  const edited = dialog?.mode === 'edit' ? customProviders.find(provider => provider.id === dialog.id) : undefined;
  // An endpoint removed while its dialog is open closes the dialog.
  const dialogOpen = dialog?.mode === 'add' || edited !== undefined;

  return (
    <>
      <ProviderList
        {...listProps}
        customEndpoints={{
          empty: customProviders.length === 0,
          onAdd: () => setDialog({ mode: 'add' }),
          rows: customProviders.map(provider => (
            <CustomProviderRow
              key={provider.id}
              provider={provider}
              disabled={readOnly}
              actions={customProviderActions}
              onEdit={() => setDialog({ mode: 'edit', id: provider.id })}
            />
          )),
        }}
      />
      {dialogOpen && (
        <CustomProviderDialog
          provider={edited}
          scope={scope}
          actions={customProviderActions}
          onClose={() => setDialog(undefined)}
        />
      )}
    </>
  );
}
