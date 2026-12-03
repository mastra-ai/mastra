import type { ProviderInfo } from '@mastra/client-js';
import { useState } from 'react';
import { providerDisplayName } from '../model-picker-catalog';
import type { ProviderCredentialActions } from './provider-actions';
import {
  Dialog,
  DialogAction,
  DialogBody,
  DialogCancel,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ds/components/Dialog';

import { Input } from '@/ds/components/Input';
import { SegmentedControl, SegmentedControlItem } from '@/ds/components/SegmentedControl';
import { Txt } from '@/ds/components/Txt';

type KeyScope = 'user' | 'org';

const SCOPED_KEY_ACCESS: Record<KeyScope, string> = {
  org: 'Everyone in your organization can use this key.',
  user: 'Only you can use this key. Shared organization access stays unchanged.',
};

export interface AddApiKeyDialogProps {
  provider: ProviderInfo;
  authEnabled: boolean;
  /** Whether the viewer may share a key with the whole organization (the providers response's `orgKeyAdmin`). */
  orgKeyAdmin: boolean;
  /**
   * Scope preselected when the dialog opens. Shared contexts (factory setup)
   * pass `'org'` so the whole team can use the key; personal settings keep the
   * `'user'` default. An existing org key always wins so edits don't silently
   * narrow a shared key.
   */
  defaultScope?: KeyScope;
  fixedScope?: KeyScope;
  onSave: ProviderCredentialActions['saveKey'];
  /** `saved` is true when the dialog closes because the key was saved, false on cancel. */
  onClose: (saved: boolean) => void;
}

/** Dialog for adding or updating a provider API key, with an org/user scope choice when auth is enabled. */
export function AddApiKeyDialog({
  provider,
  authEnabled,
  orgKeyAdmin,
  defaultScope = 'user',
  fixedScope,
  onSave,
  onClose,
}: AddApiKeyDialogProps) {
  const displayName = providerDisplayName(provider.provider);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const canWriteOrgKey = !authEnabled || orgKeyAdmin;
  const preferredScope = provider.source === 'stored-org' ? 'org' : defaultScope;
  const [keyDraft, setKeyDraft] = useState('');
  const [chosenScope, setChosenScope] = useState<KeyScope>();
  const writableScope = canWriteOrgKey ? (chosenScope ?? preferredScope) : 'user';
  const scope: KeyScope = fixedScope ?? writableScope;

  const fixedScopeCredential = fixedScope === 'org' ? provider.orgCredential : provider.userCredential;
  const replacesSignIn = fixedScope !== undefined && fixedScopeCredential === 'oauth';
  const personalOnlyWarning = authEnabled && preferredScope === 'org' && !canWriteOrgKey;

  const saveKey = async () => {
    const key = keyDraft.trim();
    if (!key || saving) return;
    setError(undefined);
    setSaving(true);
    try {
      await onSave({
        provider: provider.provider,
        key,
        envVar: provider.envVar,
        ...(authEnabled ? { scope } : {}),
      });
      onClose(true);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  };

  const close = () => {
    if (!saving) onClose(false);
  };

  return (
    <Dialog open onOpenChange={open => !open && close()} pending={saving}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>API key for {displayName}</DialogTitle>
          <DialogDescription>
            The key is stored securely and never displayed again.
            {fixedScope && ` ${SCOPED_KEY_ACCESS[fixedScope]}`}
            {replacesSignIn && ' Saving replaces the provider sign-in at this scope.'}
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <Input
            autoFocus
            type="password"
            aria-label={`API key for ${displayName}`}
            placeholder="Paste API key"
            value={keyDraft}
            disabled={saving}
            onChange={event => setKeyDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter') void saveKey();
              if (event.key === 'Escape') close();
            }}
          />
          {authEnabled && !fixedScope && (
            <div className="flex items-center justify-between gap-4">
              <Txt as="span" variant="caption" tone="muted">
                Who can use this key
              </Txt>
              <SegmentedControl
                aria-label="API key access"
                value={scope}
                onValueChange={setChosenScope}
                disabled={saving}
              >
                <SegmentedControlItem value="user">Just me</SegmentedControlItem>
                <SegmentedControlItem
                  value="org"
                  disabled={!canWriteOrgKey}
                  title={canWriteOrgKey ? undefined : 'Only org admins can share a key with everyone'}
                >
                  Everyone in org
                </SegmentedControlItem>
              </SegmentedControl>
            </div>
          )}
          {personalOnlyWarning && (
            <Txt as="p" variant="caption" tone="muted" role="note">
              Only you will be able to use this key. Ask an org admin to add a shared {displayName} key so teammates can
              use it too.
            </Txt>
          )}
          {error && (
            <Txt as="p" variant="caption" className="text-destructive-foreground" role="alert">
              {error}
            </Txt>
          )}
        </DialogBody>
        <DialogFooter>
          <DialogCancel>Cancel</DialogCancel>
          <DialogAction
            disabled={!keyDraft.trim()}
            onConfirm={() => void saveKey()}
            loading={saving}
          >
            Save
          </DialogAction>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
