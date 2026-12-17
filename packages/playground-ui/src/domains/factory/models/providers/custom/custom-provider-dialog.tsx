import type { CustomProviderInfo } from '@mastra/client-js';

import { useState } from 'react';
import type { CustomProviderActions } from '../provider-actions';
import { SCOPE_AUDIENCE } from '../provider-credential';
import type { CredentialScope } from '../provider-credential';
import { CustomProviderForm } from './custom-provider-form';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/ds/components/Dialog';

/** Adds a custom OpenAI-compatible endpoint to a provider list, or edits one in it. It cannot close mid-save. */
export function CustomProviderDialog({
  provider,
  scope,
  actions,
  onClose,
}: {
  /** The endpoint to edit. Absent to add one. */
  provider: CustomProviderInfo | undefined;
  /** The list a new endpoint is added to. An edited one stays where it is saved. */
  scope: CredentialScope;
  actions: Pick<CustomProviderActions, 'check' | 'save'>;
  onClose: () => void;
}) {
  const savedAt = provider?.scope ?? scope;
  const [saving, setSaving] = useState(false);
  return (
    <Dialog open onOpenChange={open => !open && onClose()} pending={saving}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{provider ? `Edit ${provider.name}` : 'Add custom endpoint'}</DialogTitle>
          <DialogDescription>Any OpenAI-compatible API. {SCOPE_AUDIENCE[savedAt]}</DialogDescription>
        </DialogHeader>
        <CustomProviderForm
          provider={provider}
          scope={savedAt}
          actions={actions}
          onCancel={onClose}
          onSaved={onClose}
          onSavingChange={setSaving}
        />
      </DialogContent>
    </Dialog>
  );
}
