'use client';

import { AlertDialog } from '@/ds/components/AlertDialog';
import { Button } from '@/ds/components/Button';
import { TrashIcon } from '@/ds/icons/TrashIcon';
import { usePendingAction } from '@/hooks/use-pending-action';
import { toast } from '@/utils/toast';

export interface DeleteDatasetDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  datasetName: string;
  /** Deletes the dataset. The dialog shows its progress; a rejection keeps it open and says why. */
  onDelete: () => Promise<void>;
  onSuccess?: () => void;
}

export function DeleteDatasetDialog({
  open,
  onOpenChange,
  datasetName,
  onDelete,
  onSuccess,
}: DeleteDatasetDialogProps) {
  const deletion = usePendingAction(onDelete, {
    onError: error =>
      toast.error(`Failed to delete dataset: ${error instanceof Error ? error.message : 'Unknown error'}`),
  });

  const handleDelete = async () => {
    if (!(await deletion.run())) return;
    toast.success('Dataset deleted successfully');
    onOpenChange(false);
    onSuccess?.();
  };

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialog.Content>
        <AlertDialog.Header>
          <AlertDialog.Title>Delete Dataset</AlertDialog.Title>
          <AlertDialog.Description>
            Are you sure you want to delete &quot;{datasetName}&quot;? This will permanently delete the dataset, all its
            items, and run history. This action cannot be undone.
          </AlertDialog.Description>
        </AlertDialog.Header>
        <AlertDialog.Footer>
          <AlertDialog.Cancel disabled={deletion.isRunning}>Cancel</AlertDialog.Cancel>
          <Button
            icon={<TrashIcon />}
            variant="primary"
            loading={deletion.isRunning}
            onClick={() => void handleDelete()}
          >
            Delete
          </Button>
        </AlertDialog.Footer>
      </AlertDialog.Content>
    </AlertDialog>
  );
}
