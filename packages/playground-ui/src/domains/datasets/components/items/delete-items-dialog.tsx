'use client';

import { useState } from 'react';
import { AlertDialog } from '@/ds/components/AlertDialog';
import { Button } from '@/ds/components/Button';
import { Notice } from '@/ds/components/Notice';
import { TrashIcon } from '@/ds/icons/TrashIcon';
import { usePendingAction } from '@/hooks/use-pending-action';
import { pluralize } from '@/lib/string';

export function DeleteItemsDialog({
  count,
  onDelete,
  onClose,
}: {
  count: number;
  onDelete: () => Promise<void>;
  onClose: () => void;
}) {
  const [failure, setFailure] = useState<string>();
  const deletion = usePendingAction(onDelete, {
    onError: error => setFailure(error instanceof Error ? error.message : 'Unknown error'),
  });

  return (
    <AlertDialog
      open
      onOpenChange={open => {
        if (!open && !deletion.isRunning) onClose();
      }}
    >
      <AlertDialog.Content>
        <AlertDialog.Header>
          <AlertDialog.Title>Delete Items</AlertDialog.Title>
          <AlertDialog.Description>
            Are you sure you want to delete {pluralize(count, 'item')}? This action cannot be undone.
          </AlertDialog.Description>
        </AlertDialog.Header>
        {deletion.failed && failure && (
          <Notice variant="destructive" role="alert">
            <Notice.Message>Could not delete the items: {failure}</Notice.Message>
          </Notice>
        )}
        <AlertDialog.Footer>
          <AlertDialog.Cancel disabled={deletion.isRunning}>Cancel</AlertDialog.Cancel>
          <Button
            icon={<TrashIcon />}
            variant="primary"
            loading={deletion.isRunning}
            onClick={async () => {
              if (await deletion.run()) onClose();
            }}
          >
            Delete
          </Button>
        </AlertDialog.Footer>
      </AlertDialog.Content>
    </AlertDialog>
  );
}
