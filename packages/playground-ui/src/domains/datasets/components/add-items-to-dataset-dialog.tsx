'use client';

import type { AddDatasetItemParams, DatasetItem, DatasetRecord } from '@mastra/client-js';
import { useState } from 'react';
import { isRecord } from '../utils/item-payload-guards';
import {
  Dialog,
  DialogAction,
  DialogBody,
  DialogCancel,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ds/components/Dialog';
import { Field, FieldLabel } from '@/ds/components/Field';
import { Form } from '@/ds/components/Form';
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/ds/components/Select';
import { Txt } from '@/ds/components/Txt';
import { toast } from '@/utils/toast';

export interface AddItemsToDatasetDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The items to copy. */
  items: DatasetItem[];
  /** The datasets the items can be copied to, as the host loaded them (leave the current one out). */
  datasets: DatasetRecord[];
  /** Adds one copied item; the dialog copies them one by one and shows its progress. */
  onAddItem: (params: AddDatasetItemParams) => Promise<unknown>;
  onSuccess?: (datasetId: string) => void;
}

export function AddItemsToDatasetDialog({
  open,
  onOpenChange,
  items,
  datasets,
  onAddItem,
  onSuccess,
}: AddItemsToDatasetDialogProps) {
  const [selectedDatasetId, setSelectedDatasetId] = useState<string>('');
  const [isAdding, setIsAdding] = useState(false);
  const [progress, setProgress] = useState(0);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!selectedDatasetId) {
      toast.error('Please select a dataset');
      return;
    }

    setIsAdding(true);
    setProgress(0);

    try {
      for (const [i, item] of items.entries()) {
        await onAddItem({
          datasetId: selectedDatasetId,
          input: item.input,
          groundTruth: item.groundTruth,
          metadata: isRecord(item.metadata) ? item.metadata : undefined,
        });
        setProgress(i + 1);
      }

      const targetDataset = datasets.find(dataset => dataset.id === selectedDatasetId);
      toast.success(`Added ${items.length} item${items.length !== 1 ? 's' : ''} to "${targetDataset?.name}"`);

      setSelectedDatasetId('');
      setIsAdding(false);
      setProgress(0);
      onOpenChange(false);

      onSuccess?.(selectedDatasetId);
    } catch (error) {
      toast.error(`Failed to add items: ${error instanceof Error ? error.message : 'Unknown error'}`);
      setIsAdding(false);
      setProgress(0);
    }
  };

  const progressPercent = items.length > 0 ? (progress / items.length) * 100 : 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange} pending={isAdding}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add Items to Dataset</DialogTitle>
        </DialogHeader>
        <Form onSubmit={handleSubmit}>
          <DialogBody>
            <Field>
              <FieldLabel required>Target Dataset</FieldLabel>
              <Select value={selectedDatasetId} onValueChange={setSelectedDatasetId} disabled={isAdding}>
                <SelectTrigger>
                  <SelectValue placeholder="Select a dataset" />
                </SelectTrigger>
                <SelectContent>
                  {datasets.length === 0 ? (
                    <Txt as="p" variant="body" tone="muted" className="px-2 py-4 text-center">
                      No other datasets available
                    </Txt>
                  ) : (
                    datasets.map(dataset => (
                      <SelectItem key={dataset.id} value={dataset.id}>
                        {dataset.name}
                      </SelectItem>
                    ))
                  )}
                </SelectContent>
              </Select>
            </Field>

            <Txt tone="muted">
              {items.length} item{items.length !== 1 ? 's' : ''} will be copied to the selected dataset
            </Txt>

            {isAdding && (
              <div className="space-y-2">
                <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full bg-success-indicator transition-all duration-200"
                    style={{ width: `${progressPercent}%` }}
                  />
                </div>
                <Txt tone="muted">
                  Adding items: {progress} / {items.length}
                </Txt>
              </div>
            )}
          </DialogBody>
          <DialogFooter>
            <DialogCancel onClick={() => setSelectedDatasetId('')}>Cancel</DialogCancel>
            <DialogAction type="submit" disabled={!selectedDatasetId || datasets.length === 0}>
              Add items
            </DialogAction>
          </DialogFooter>
        </Form>
      </DialogContent>
    </Dialog>
  );
}

/** The copy dialog while the host loads the datasets the items can go to. */
export function AddItemsToDatasetDialogSkeleton({
  open,
  onOpenChange,
}: Pick<AddItemsToDatasetDialogProps, 'open' | 'onOpenChange'>) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add Items to Dataset</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <Field>
            <FieldLabel required>Target Dataset</FieldLabel>
            <Select disabled>
              <SelectTrigger>
                <SelectValue placeholder="Loading datasets..." />
              </SelectTrigger>
            </Select>
          </Field>
        </DialogBody>
        <DialogFooter>
          <DialogCancel>Cancel</DialogCancel>
          <DialogAction type="submit" disabled>
            Add items
          </DialogAction>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
