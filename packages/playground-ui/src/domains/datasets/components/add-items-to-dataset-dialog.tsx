'use client';

import type { DatasetRecord } from '@mastra/client-js';
import { useState } from 'react';
import type { ReactNode } from 'react';
import type { OnDatasetCopyProgress } from '../utils/dataset-item-copy';
import { DatasetCopyProgress } from './dataset-copy-progress';
import { LoadRetryNotice } from './load-retry-notice';
import { useDatasetCopyAction } from './use-dataset-copy-action';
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
  /** How many items are copied. */
  itemCount: number;
  /** The datasets the items can be copied to, as the host loaded them (leave the current one out). */
  datasets: DatasetRecord[];
  /** Copies the items to the picked dataset (e.g. Studio's `useDatasetItemsCopy().copyItems`), reporting its progress. */
  onAdd: (datasetId: string, onProgress: OnDatasetCopyProgress) => Promise<unknown>;
  onSuccess?: (datasetId: string) => void;
}

const reason = (error: unknown) => (error instanceof Error ? error.message : 'Unknown error');
const items = (count: number) => `${count} item${count === 1 ? '' : 's'}`;

type CopyAction = ReturnType<typeof useDatasetCopyAction<[string]>>;

function TargetDatasetForm({
  itemCount,
  datasets,
  copy,
}: Pick<AddItemsToDatasetDialogProps, 'itemCount' | 'datasets'> & { copy: CopyAction }) {
  const [selectedDatasetId, setSelectedDatasetId] = useState('');

  return (
    <Form
      onSubmit={event => {
        event.preventDefault();
        if (selectedDatasetId) void copy.run(selectedDatasetId);
      }}
    >
      <DialogBody>
        <Field>
          <FieldLabel required>Target Dataset</FieldLabel>
          <Select value={selectedDatasetId} onValueChange={setSelectedDatasetId} disabled={copy.isRunning}>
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
        <Txt tone="muted">{items(itemCount)} will be copied to the selected dataset</Txt>
        {copy.progress && <DatasetCopyProgress progress={copy.progress} />}
      </DialogBody>
      <DialogFooter>
        <DialogCancel>Cancel</DialogCancel>
        <DialogAction type="submit" disabled={!selectedDatasetId}>
          Add items
        </DialogAction>
      </DialogFooter>
    </Form>
  );
}

/** Copies items to another dataset the host lists, through its `onAdd`. */
export function AddItemsToDatasetDialog({
  open,
  onOpenChange,
  itemCount,
  datasets,
  onAdd,
  onSuccess,
}: AddItemsToDatasetDialogProps) {
  const copy = useDatasetCopyAction(
    async (datasetId: string, onProgress: OnDatasetCopyProgress) => {
      await onAdd(datasetId, onProgress);
      const target = datasets.find(dataset => dataset.id === datasetId);
      toast.success(`Added ${items(itemCount)} to "${target?.name ?? datasetId}"`);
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
        <TargetDatasetForm itemCount={itemCount} datasets={datasets} copy={copy} />
      </DialogContent>
    </Dialog>
  );
}

/** The copy dialog before the host has the datasets: the target field it is given, and no way to add yet. */
function PendingTargetDialog({
  open,
  onOpenChange,
  targetField,
}: Pick<AddItemsToDatasetDialogProps, 'open' | 'onOpenChange'> & { targetField: ReactNode }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add Items to Dataset</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <Field>
            <FieldLabel required>Target Dataset</FieldLabel>
            {targetField}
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

/** The copy dialog while the host loads the datasets the items can go to. */
export function AddItemsToDatasetDialogSkeleton(props: Pick<AddItemsToDatasetDialogProps, 'open' | 'onOpenChange'>) {
  return (
    <PendingTargetDialog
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

/** The copy dialog when the host failed to load the datasets the items can go to: it offers to try again. */
export function AddItemsToDatasetDialogError({
  onRetry,
  ...props
}: Pick<AddItemsToDatasetDialogProps, 'open' | 'onOpenChange'> & { onRetry: () => void }) {
  return (
    <PendingTargetDialog
      {...props}
      targetField={<LoadRetryNotice message="Could not load the datasets." onRetry={onRetry} />}
    />
  );
}
