'use client';
import type { DatasetRecord } from '@mastra/client-js';
import type { NewDatasetFields, OnDatasetCopyProgress } from '../utils/dataset-item-copy';
import { DuplicateDatasetForm } from './duplicate-dataset-form';
import { useDatasetCopyAction } from './use-dataset-copy-action';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/ds/components/Dialog';
import { toast } from '@/utils/toast';

export interface DuplicateDatasetDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The dataset being duplicated: its name and description prefill the copy. */
  source: Pick<DatasetRecord, 'name' | 'description'>;
  /**
   * Creates the copy with every item of the source (e.g. Studio's `useDatasetItemsCopy().duplicate`), reporting its
   * progress, and resolves with the copy.
   */
  onDuplicate: (fields: NewDatasetFields, onProgress: OnDatasetCopyProgress) => Promise<{ id: string }>;
  onSuccess?: (datasetId: string) => void;
}

const reason = (error: unknown) => (error instanceof Error ? error.message : 'Unknown error');

/** Copies a dataset and its items into a new dataset, through the host's `onDuplicate`. */
export function DuplicateDatasetDialog({
  open,
  onOpenChange,
  source,
  onDuplicate,
  onSuccess,
}: DuplicateDatasetDialogProps) {
  const duplication = useDatasetCopyAction(
    async (fields: NewDatasetFields, onProgress: OnDatasetCopyProgress) => {
      const copy = await onDuplicate(fields, onProgress);
      toast.success('Dataset duplicated');
      onOpenChange(false);
      onSuccess?.(copy.id);
    },
    error => toast.error(`Failed to duplicate dataset: ${reason(error)}`),
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange} pending={duplication.isRunning}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Duplicate Dataset</DialogTitle>
        </DialogHeader>
        {/* Mounted only while open, so every opening starts from the source's name and description. */}
        <DuplicateDatasetForm source={source} duplication={duplication} />
      </DialogContent>
    </Dialog>
  );
}
