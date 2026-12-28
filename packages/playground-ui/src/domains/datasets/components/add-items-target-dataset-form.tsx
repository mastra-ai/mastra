'use client';

import { useState } from 'react';
import type { AddItemsToDatasetDialogProps } from './add-items-to-dataset-dialog';
import { DatasetCopyProgress } from './dataset-copy-progress';
import type { useDatasetCopyAction } from './use-dataset-copy-action';
import { DialogAction, DialogBody, DialogCancel, DialogFooter } from '@/ds/components/Dialog';
import { Field, FieldLabel } from '@/ds/components/Field';
import { Form } from '@/ds/components/Form';
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/ds/components/Select';
import { Txt } from '@/ds/components/Txt';
import { pluralize } from '@/lib/string';

export type CopyAction = ReturnType<typeof useDatasetCopyAction<[string]>>;

export function AddItemsTargetDatasetForm({
  itemCount,
  datasets,
  targetNotice,
  copy,
}: Pick<AddItemsToDatasetDialogProps, 'itemCount' | 'datasets' | 'targetNotice'> & { copy: CopyAction }) {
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
                <div className="px-2 py-4">
                  <Txt as="p" variant="body" tone="muted" align="center">
                    No other datasets available
                  </Txt>
                </div>
              ) : (
                datasets.map(dataset => (
                  <SelectItem key={dataset.id} value={dataset.id}>
                    {dataset.name}
                  </SelectItem>
                ))
              )}
            </SelectContent>
          </Select>
          {targetNotice}
        </Field>
        <Txt tone="muted">{pluralize(itemCount, 'item')} will be copied to the selected dataset</Txt>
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
