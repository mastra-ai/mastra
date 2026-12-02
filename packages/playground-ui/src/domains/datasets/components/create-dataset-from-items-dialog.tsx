'use client';

import { useState } from 'react';
import type { NewDatasetFields } from '../hooks/use-dataset-items-copy';
import type { OnDatasetCopyProgress } from '../utils/dataset-item-copy';
import { DatasetCopyProgress } from './dataset-copy-progress';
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
import { Input } from '@/ds/components/Input';
import { Txt } from '@/ds/components/Txt';
import { toast } from '@/utils/toast';

export interface CreateDatasetFromItemsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** How many items the new dataset gets. */
  itemCount: number;
  /**
   * Creates the dataset with copies of the items (e.g. `useDatasetItemsCopy().createFromItems`), reporting its
   * progress, and resolves with it.
   */
  onCreate: (fields: NewDatasetFields, onProgress: OnDatasetCopyProgress) => Promise<{ id: string }>;
  onSuccess?: (datasetId: string) => void;
}

const reason = (error: unknown) => (error instanceof Error ? error.message : 'Unknown error');
const items = (count: number) => `${count} item${count === 1 ? '' : 's'}`;

type CreationAction = ReturnType<typeof useDatasetCopyAction<[NewDatasetFields]>>;

function NewDatasetForm({ itemCount, creation }: { itemCount: number; creation: CreationAction }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');

  return (
    <Form
      onSubmit={event => {
        event.preventDefault();
        void creation.run({ name: name.trim(), description: description.trim() || undefined });
      }}
    >
      <DialogBody>
        <Field>
          <FieldLabel required>Name</FieldLabel>
          <Input
            required
            value={name}
            onChange={e => setName(e.target.value)}
            placeholder="Enter dataset name"
            autoFocus
            disabled={creation.isRunning}
          />
        </Field>
        <Field>
          <FieldLabel>Description</FieldLabel>
          <Input
            value={description}
            onChange={e => setDescription(e.target.value)}
            placeholder="Enter dataset description (optional)"
            disabled={creation.isRunning}
          />
        </Field>
        <Txt tone="muted">{items(itemCount)} will be copied to the new dataset</Txt>
        {creation.progress && <DatasetCopyProgress progress={creation.progress} />}
      </DialogBody>
      <DialogFooter>
        <DialogCancel>Cancel</DialogCancel>
        <DialogAction type="submit" disabled={!name.trim()}>
          Create dataset
        </DialogAction>
      </DialogFooter>
    </Form>
  );
}

/** Creates a dataset from items, through the host's `onCreate`. */
export function CreateDatasetFromItemsDialog({
  open,
  onOpenChange,
  itemCount,
  onCreate,
  onSuccess,
}: CreateDatasetFromItemsDialogProps) {
  const creation = useDatasetCopyAction(
    async (fields: NewDatasetFields, onProgress: OnDatasetCopyProgress) => {
      const dataset = await onCreate(fields, onProgress);
      toast.success(`Dataset created with ${items(itemCount)}`);
      onOpenChange(false);
      onSuccess?.(dataset.id);
    },
    error => toast.error(`Failed to create dataset: ${reason(error)}`),
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange} pending={creation.isRunning}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Create Dataset from Items</DialogTitle>
        </DialogHeader>
        {/* Mounted only while open, so every opening starts empty. */}
        <NewDatasetForm itemCount={itemCount} creation={creation} />
      </DialogContent>
    </Dialog>
  );
}
