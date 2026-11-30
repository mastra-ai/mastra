import type { CustomProviderInfo } from '@mastra/client-js';

import { useCustomProviderSavePending } from '@mastra/react/hooks/factory';
import { SCOPE_AUDIENCE } from '../provider-credential';
import type { CredentialScope } from '../provider-credential';
import { CustomProviderForm } from './custom-provider-form';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/ds/components/Dialog';

/** Adds a custom OpenAI-compatible endpoint to a provider list, or edits one in it. It cannot close mid-save. */
export function CustomProviderDialog({
  provider,
  scope,
  onClose,
}: {
  /** The endpoint to edit. Absent to add one. */
  provider: CustomProviderInfo | undefined;
  /** The list a new endpoint is added to. An edited one stays where it is saved. */
  scope: CredentialScope;
  onClose: () => void;
}) {
  const savedAt = provider?.scope ?? scope;
  const saving = useCustomProviderSavePending();
  return (
    <Dialog open onOpenChange={open => !open && onClose()} pending={saving}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{provider ? `Edit ${provider.name}` : 'Add custom endpoint'}</DialogTitle>
          <DialogDescription>Any OpenAI-compatible API. {SCOPE_AUDIENCE[savedAt]}</DialogDescription>
        </DialogHeader>
        <CustomProviderForm provider={provider} scope={savedAt} onCancel={onClose} onSaved={onClose} />
      </DialogContent>
    </Dialog>
  );
}
