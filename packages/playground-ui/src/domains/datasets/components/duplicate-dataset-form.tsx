'use client';

import { useState } from 'react';
import type { NewDatasetFields } from '../utils/dataset-item-copy';
import { DatasetCopyProgress } from './dataset-copy-progress';
import type { DuplicateDatasetDialogProps } from './duplicate-dataset-dialog';
import type { useDatasetCopyAction } from './use-dataset-copy-action';
import { DialogAction, DialogBody, DialogCancel, DialogFooter } from '@/ds/components/Dialog';
import { Field, FieldLabel } from '@/ds/components/Field';
import { Form } from '@/ds/components/Form';
import { Input } from '@/ds/components/Input';
import { Txt } from '@/ds/components/Txt';

export type DuplicationAction = ReturnType<typeof useDatasetCopyAction<[NewDatasetFields]>>;

export function DuplicateDatasetForm({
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
