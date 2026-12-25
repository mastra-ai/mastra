import { useState } from 'react';
import { ROOT_PATH, trimDotSlashPath } from '../path';
import { useWorkspaceContext } from './use-workspace-context';
import type { WorkspaceCreateDirectoryHandler } from './use-workspace-context';
import { Button } from '@/ds/components/Button';
import {
  Dialog,
  DialogBody,
  DialogCancel,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ds/components/Dialog';
import { Input } from '@/ds/components/Input';
import { IconFolderAddRight } from '@/ds/icons/central/IconFolderAddRight';

export interface WorkspaceCreateDirectoryProps {
  /** Creates the folder at the typed workspace-relative path. The dialog stays open until it resolves. */
  onCreateDirectory: WorkspaceCreateDirectoryHandler;
  /** Shows "New folder" next to the icon, as in the empty workspace. */
  labeled?: boolean;
}

/** "New folder" button and its dialog; hidden when the whole workspace is read-only. */
export function WorkspaceCreateDirectory({ onCreateDirectory, labeled = false }: WorkspaceCreateDirectoryProps) {
  const { isReadOnly } = useWorkspaceContext();
  const [open, setOpen] = useState(false);
  const [path, setPath] = useState('');
  const [pending, setPending] = useState(false);

  if (isReadOnly(ROOT_PATH)) return null;

  const trimmed = trimDotSlashPath(path.trim());

  const submit = async () => {
    if (!trimmed) return;
    setPending(true);
    try {
      await onCreateDirectory(trimmed);
      setOpen(false);
      setPath('');
    } catch {
      // The host reports the failure; the dialog stays open to retry.
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      {labeled ? (
        <Button variant="ghost" icon={<IconFolderAddRight />} onClick={() => setOpen(true)}>
          New folder
        </Button>
      ) : (
        <Button variant="ghost" size="icon-sm" tooltip="New folder" onClick={() => setOpen(true)}>
          <IconFolderAddRight />
        </Button>
      )}
      <Dialog open={open} onOpenChange={setOpen} pending={pending}>
        <DialogContent size="sm">
          <form
            onSubmit={event => {
              event.preventDefault();
              void submit();
            }}
          >
            <DialogHeader>
              <DialogTitle>New folder</DialogTitle>
            </DialogHeader>
            <DialogBody>
              <Input
                autoFocus
                aria-label="Folder path"
                placeholder="docs/guides"
                value={path}
                onChange={event => setPath(event.target.value)}
              />
            </DialogBody>
            <DialogFooter>
              <DialogCancel>Cancel</DialogCancel>
              <Button type="submit" variant="primary" disabled={!trimmed} loading={pending}>
                Create
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
