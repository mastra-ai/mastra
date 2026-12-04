import type { ReactNode } from 'react';

import { SettingsSubsection } from '../preferences/settings-subsection';
import { useFactorySettingsSlice } from './factory-settings-host';
import { AlertDialog } from '@/ds/components/AlertDialog';
import { Button } from '@/ds/components/Button';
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
      /** Sandbox and workspace setup for this Factory, supplied by the host. */
      environment?: ReactNode;
      /** Omitted when the host can't delete. */
      remove?: { onDelete: () => void; pending: boolean; error?: string };
    };

export interface FactorySettingsManage {
  factory: SettingsManagedFactory;
}

export function ManageFactorySection() {
  const { factory } = useFactorySettingsSlice('manage');

  if (factory.status === 'pending') return <>{factory.skeleton}</>;
  if (factory.status === 'error') return <Notice variant="destructive">{factory.message}</Notice>;
  if (factory.status === 'empty') return <Notice variant="info">{factory.message}</Notice>;

  const { name, environment, remove } = factory;
  return (
    <>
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
