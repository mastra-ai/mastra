'use client';

import { CreateDatasetDialogForm } from './create-dataset-dialog-form';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/ds/components/Dialog';
import { usePendingAction } from '@/hooks/use-pending-action';
import { useLinkComponent } from '@/lib/framework';
import { toast } from '@/utils/toast';

export interface CreateDatasetDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Creates the dataset named `name` (scoped to whatever target the host picked) and resolves with it.
   * The dialog shows its progress; a rejection keeps it open and says why.
   */
  onCreate: (name: string) => Promise<{ id: string }>;
  /** Called with the new dataset id. When omitted, the dialog navigates to the new dataset. */
  onSuccess?: (datasetId: string) => void;
}

export function CreateDatasetDialog({ open, onOpenChange, onCreate, onSuccess }: CreateDatasetDialogProps) {
  const { navigate, paths } = useLinkComponent();

  const creation = usePendingAction(
    async (name: string) => {
      const created = await onCreate(name);
      toast.success('Dataset created successfully');
      onOpenChange(false);
      if (onSuccess) onSuccess(created.id);
      else navigate(paths.datasetLink(created.id));
    },
    {
      onError: error =>
        toast.error(`Failed to create dataset: ${error instanceof Error ? error.message : 'Unknown error'}`),
    },
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange} pending={creation.isRunning}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>Create new dataset</DialogTitle>
          <DialogDescription>Datasets group test cases used to evaluate your agents and workflows.</DialogDescription>
        </DialogHeader>
        {/* Mounted only while open, so every opening starts from a fresh form and a new default name. */}
        <CreateDatasetDialogForm onSubmit={creation.run} />
      </DialogContent>
    </Dialog>
  );
}
