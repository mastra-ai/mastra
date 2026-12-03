import { useDatasetSaveContext } from '../context/dataset-save-context-value';
import type { DatasetSaveItem } from '../context/dataset-save-context-value';
import { DatasetSaveForm } from './dataset-save-form';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/ds/components/Dialog';
import { usePendingAction } from '@/hooks/use-pending-action';
import { toast } from '@/utils/toast';

/** The JSON the save form starts from. */
export interface DatasetSaveDraft {
  input: string;
  groundTruth: string;
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : 'Unknown error');

export interface DatasetSaveDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  draft: DatasetSaveDraft;
}

/** Saves a draft as a dataset item, into the dataset the user picks among the host's. */
export function DatasetSaveDialog({ open, onOpenChange, draft }: DatasetSaveDialogProps) {
  const save = useDatasetSaveContext();
  const saving = usePendingAction(
    async (datasetId: string, item: DatasetSaveItem) => {
      await save?.onSaveItem(datasetId, item);
      onOpenChange(false);
    },
    { onError: error => toast.error(`Failed to save item: ${errorMessage(error)}`) },
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange} pending={saving.isRunning}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Save to Dataset</DialogTitle>
          <DialogDescription>Save as a dataset item for evaluation.</DialogDescription>
        </DialogHeader>
        {save && (
          <DatasetSaveForm
            draft={draft}
            renderPicker={save.renderPicker}
            isListedDataset={save.isListedDataset}
            saving={saving.isRunning}
            onSave={(datasetId, item) => void saving.run(datasetId, item)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
