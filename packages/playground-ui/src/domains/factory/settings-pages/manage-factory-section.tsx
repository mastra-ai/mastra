import { useState } from 'react';
import type { ReactNode } from 'react';

import { SettingsSubsection } from '../preferences/settings-subsection';
import { useFactorySettingsSlice } from './factory-settings-host';
import { AlertDialog } from '@/ds/components/AlertDialog';
import { Button } from '@/ds/components/Button';
import { Input } from '@/ds/components/Input';
import { Notice } from '@/ds/components/Notice';

import { TrashIcon } from '@/ds/icons/TrashIcon';

import { SettingsContainer, SettingsNoticeRow, SettingsRow } from '@/ds/new/settings';

export type SettingsManagedFactory =
  | { status: 'pending'; skeleton: ReactNode }
  | { status: 'error'; message: string }
  | { status: 'empty'; message: string }
  | {
      status: 'success';
      name: string;
      /** Omitted when the host can't rename. */
      rename?: { onRename: (name: string) => Promise<unknown>; pending: boolean; error?: string };
      /** Sandbox and workspace setup for this Factory, supplied by the host. */
      environment?: ReactNode;
      /** Omitted when the host can't delete. */
      remove?: { onDelete: () => void; pending: boolean; error?: string };
    };

export interface FactorySettingsManage {
  factory: SettingsManagedFactory;
}

function FactoryNameRow({
  name,
  rename,
}: {
  name: string;
  rename: NonNullable<Extract<SettingsManagedFactory, { status: 'success' }>['rename']>;
}) {
  const [draft, setDraft] = useState<string>();
  const [prevName, setPrevName] = useState(name);
  const [validationError, setValidationError] = useState<string>();
  const [errorDismissed, setErrorDismissed] = useState(false);

  if (prevName !== name) {
    setPrevName(name);
    setDraft(undefined);
    setValidationError(undefined);
    setErrorDismissed(false);
  }

  const current = draft ?? name;
  const trimmed = current.trim();
  const dirty = trimmed !== name;
  const errorMsg = validationError ?? (errorDismissed ? undefined : rename.error);

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!trimmed) {
      setValidationError('Factory name cannot be empty.');
      return;
    }
    if (!dirty) {
      setDraft(undefined);
      setValidationError(undefined);
      setErrorDismissed(true);
      return;
    }
    setValidationError(undefined);
    setErrorDismissed(false);
    void rename.onRename(trimmed).then(
      () => setDraft(undefined),
      () => {},
    );
  };

  return (
    <SettingsSubsection scope="factory" title="General">
      <SettingsContainer>
        <SettingsRow label="Factory name" description="Shown in the sidebar and factory switcher." errorMsg={errorMsg}>
          <form className="flex min-w-0 items-center gap-2" onSubmit={handleSubmit}>
            <Input
              size="sm"
              className="w-55 max-w-full"
              value={current}
              maxLength={200}
              placeholder="Factory name"
              disabled={rename.pending}
              onChange={event => {
                setDraft(event.target.value);
                if (validationError) setValidationError(undefined);
                if (!errorDismissed) setErrorDismissed(true);
              }}
              onKeyDown={event => {
                if (event.key === 'Escape') {
                  setDraft(undefined);
                  setValidationError(undefined);
                  setErrorDismissed(true);
                }
              }}
            />
            <Button
              type="submit"
              size="sm"
              variant="primary"
              disabled={!dirty || !trimmed || rename.pending}
              loading={rename.pending}
            >
              Save
            </Button>
          </form>
        </SettingsRow>
      </SettingsContainer>
    </SettingsSubsection>
  );
}

export function ManageFactorySection() {
  const { factory } = useFactorySettingsSlice('manage');

  if (factory.status === 'pending') return <>{factory.skeleton}</>;
  if (factory.status === 'error') return <Notice variant="destructive">{factory.message}</Notice>;
  if (factory.status === 'empty') return <Notice variant="info">{factory.message}</Notice>;

  const { name, rename, environment, remove } = factory;
  return (
    <>
      {rename && <FactoryNameRow name={name} rename={rename} />}
      {environment}
      {remove && (
        <SettingsSubsection scope="factory" title="Danger zone">
          <SettingsContainer>
            <SettingsRow label={`Delete ${name}`} description="Also unlinks its repositories.">
              <AlertDialog>
                <AlertDialog.Trigger
                  render={
                    <Button
                      size="sm"
                      variant="destructive-ghost"
                      icon={<TrashIcon />}
                      loading={remove.pending}
                      aria-label={`Delete ${name}`}
                    >
                      Delete
                    </Button>
                  }
                />
                <AlertDialog.Content>
                  <AlertDialog.Header>
                    <AlertDialog.Title>Delete {name}?</AlertDialog.Title>
                    <AlertDialog.Description>
                      This deletes the Factory and unlinks its repositories. It cannot be undone.
                    </AlertDialog.Description>
                  </AlertDialog.Header>
                  <AlertDialog.Footer>
                    <AlertDialog.Cancel>Cancel</AlertDialog.Cancel>
                    <AlertDialog.Action onClick={remove.onDelete}>Delete</AlertDialog.Action>
                  </AlertDialog.Footer>
                </AlertDialog.Content>
              </AlertDialog>
            </SettingsRow>
            {remove.error && (
              <SettingsNoticeRow>
                <Notice variant="destructive">{remove.error}</Notice>
              </SettingsNoticeRow>
            )}
          </SettingsContainer>
        </SettingsSubsection>
      )}
    </>
  );
}
