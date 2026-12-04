import { AddApiKeyDialog as SharedAddApiKeyDialog } from '@mastra/playground-ui/domains/factory';
import type { AddApiKeyDialogProps } from '@mastra/playground-ui/domains/factory';

import { useOrgKeyAdminQuery, useSaveProviderKey } from '../../../../hooks/use-providers';

/** The shared API key dialog, saving through Factory's server. */
export function AddApiKeyDialog(props: Omit<AddApiKeyDialogProps, 'onSave' | 'orgKeyAdmin'>) {
  const { mutateAsync: saveKey } = useSaveProviderKey();
  // A server that does not report it leaves the check to its write routes.
  const { data: orgKeyAdmin = true } = useOrgKeyAdminQuery();
  return <SharedAddApiKeyDialog {...props} orgKeyAdmin={orgKeyAdmin} onSave={saveKey} />;
}
