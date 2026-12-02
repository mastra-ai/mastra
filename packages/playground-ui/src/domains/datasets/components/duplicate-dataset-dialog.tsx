'use client';
import type { DatasetRecord } from '@mastra/client-js';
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

export interface DuplicateDatasetDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The dataset being duplicated: its name and description prefill the copy. */
  source: Pick<DatasetRecord, 'name' | 'description'>;
  /**
   * Creates the copy with every item of the source (e.g. `useDatasetItemsCopy().duplicate`), reporting its
   * progress, and resolves with the copy.
   */
  onDuplicate: (fields: NewDatasetFields, onProgress: OnDatasetCopyProgress) => Promise<{ id: string }>;
  onSuccess?: (datasetId: string) => void;
}

const reason = (error: unknown) => (error instanceof Error ? error.message : 'Unknown error');

type DuplicationAction = ReturnType<typeof useDatasetCopyAction<[NewDatasetFields]>>;

function DuplicateDatasetForm({
  source,
  duplication,
}: {
  source: DuplicateDatasetDialogProps['source'];
  duplication: DuplicationAction;
}) {
  const [name, setName] = useState(`${source.name} (Copy)`);
  const [description, setDescription] = useState(source.description ?? '');

  return (
    <Form
      onSubmit={event => {
        event.preventDefault();
        void duplication.run({ name: name.trim(), description: description.trim() || undefined });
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
            disabled={duplication.isRunning}
          />
        </Field>
        <Field>
          <FieldLabel>Description</FieldLabel>
          <Input
            value={description}
            onChange={e => setDescription(e.target.value)}
            placeholder="Enter dataset description (optional)"
            disabled={duplication.isRunning}
          />
        </Field>
        <Txt tone="muted">All items from &quot;{source.name}&quot; will be copied to the new dataset</Txt>
        {duplication.progress && <DatasetCopyProgress progress={duplication.progress} />}
      </DialogBody>
      <DialogFooter>
        <DialogCancel>Cancel</DialogCancel>
        <DialogAction type="submit" disabled={!name.trim()}>
          Duplicate dataset
        </DialogAction>
      </DialogFooter>
    </Form>
  );
}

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
