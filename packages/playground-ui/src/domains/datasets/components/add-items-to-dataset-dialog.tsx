'use client';

import type { DatasetRecord } from '@mastra/client-js';
import type { ReactNode } from 'react';
import type { OnDatasetCopyProgress } from '../utils/dataset-item-copy';
import { AddItemsPendingTargetDialog } from './add-items-pending-target-dialog';
import { AddItemsTargetDatasetForm } from './add-items-target-dataset-form';
import { useDatasetCopyAction } from './use-dataset-copy-action';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/ds/components/Dialog';
import { Select, SelectTrigger, SelectValue } from '@/ds/components/Select';
import { pluralize } from '@/lib/string';
import { toast } from '@/utils/toast';

export interface AddItemsToDatasetDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** How many items are copied. */
  itemCount: number;
  /** The datasets the items can be copied to, as the host loaded them (leave the current one out). */
  datasets: DatasetRecord[];
  /**
   * Shown under the target field, next to the datasets that loaded: e.g. `<DatasetPickerIncomplete>` when a later
   * page of datasets failed, so the person can load the others.
   */
  targetNotice?: ReactNode;
  /** Copies the items to the picked dataset (e.g. Studio's `useDatasetItemsCopy().copyItems`), reporting its progress. */
  onAdd: (datasetId: string, onProgress: OnDatasetCopyProgress) => Promise<unknown>;
  onSuccess?: (datasetId: string) => void;
}

const reason = (error: unknown) => (error instanceof Error ? error.message : 'Unknown error');

/** Copies items to another dataset the host lists, through its `onAdd`. */
export function AddItemsToDatasetDialog({
  open,
  onOpenChange,
  itemCount,
  datasets,
  targetNotice,
  onAdd,
  onSuccess,
}: AddItemsToDatasetDialogProps) {
  const copy = useDatasetCopyAction(
    async (datasetId: string, onProgress: OnDatasetCopyProgress) => {
      await onAdd(datasetId, onProgress);
      const target = datasets.find(dataset => dataset.id === datasetId);
      toast.success(`Added ${pluralize(itemCount, 'item')} to "${target?.name ?? datasetId}"`);
      onOpenChange(false);
      onSuccess?.(datasetId);
    },
    error => toast.error(`Failed to add items: ${reason(error)}`),
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange} pending={copy.isRunning}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add Items to Dataset</DialogTitle>
        </DialogHeader>
        {/* Mounted only while open, so every opening starts without a pick. */}
        <AddItemsTargetDatasetForm itemCount={itemCount} datasets={datasets} targetNotice={targetNotice} copy={copy} />
      </DialogContent>
    </Dialog>
  );
}

/** The copy dialog while the host loads the datasets the items can go to. */
export function AddItemsToDatasetDialogSkeleton(props: Pick<AddItemsToDatasetDialogProps, 'open' | 'onOpenChange'>) {
  return (
    <AddItemsPendingTargetDialog
      {...props}
      targetField={
        <Select disabled>
          <SelectTrigger>
            <SelectValue placeholder="Loading datasets..." />
          </SelectTrigger>
        </Select>
      }
    />
  );
}
