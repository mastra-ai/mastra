'use client';

import { useState } from 'react';
import type { NewDatasetFields } from '../utils/dataset-item-copy';
import { DatasetCopyProgress } from './dataset-copy-progress';
import type { useDatasetCopyAction } from './use-dataset-copy-action';
import { DialogAction, DialogBody, DialogCancel, DialogFooter } from '@/ds/components/Dialog';
import { Field, FieldLabel } from '@/ds/components/Field';
import { Form } from '@/ds/components/Form';
import { Input } from '@/ds/components/Input';
import { Txt } from '@/ds/components/Txt';
import { pluralize } from '@/lib/string';

export type CreationAction = ReturnType<typeof useDatasetCopyAction<[NewDatasetFields]>>;

export function NewDatasetForm({ itemCount, creation }: { itemCount: number; creation: CreationAction }) {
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
        <Txt tone="muted">{pluralize(itemCount, 'item')} will be copied to the new dataset</Txt>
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
