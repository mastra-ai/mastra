'use client';

import { createContext, useContext } from 'react';
import { SavingContext } from './dataset-picker-saving-context';
import type { SaveAsDatasetPickerProps } from './save-as-dataset-item-dialog-types';
import { Field, FieldLabel } from '@/ds/components/Field';
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/ds/components/Select';
import { Txt } from '@/ds/components/Txt';

/**
 * The dataset field over the datasets the host loaded. The host keeps the pick: a pick that is not listed
 * shows no selection, and the field stays open to pick again.
 */
export function DatasetPicker({ datasets, value, onValueChange, onCreateDataset }: SaveAsDatasetPickerProps) {
  const isSaving = useContext(SavingContext);
  const isListed = datasets.some(dataset => dataset.id === value);

  return (
    <Field>
      <FieldLabel required>Dataset</FieldLabel>
      <Select
        // Base UI resets an unmatched non-null value to null when items change; null means "no selection".
        value={isListed ? value : null}
        onValueChange={next => {
          if (next === CREATE_DATASET_VALUE) onCreateDataset?.();
          else if (next) onValueChange(next);
        }}
        disabled={isSaving}
      >
        <SelectTrigger>
          <SelectValue placeholder="Select a dataset" />
        </SelectTrigger>
        <SelectContent>
          {onCreateDataset && <SelectItem value={CREATE_DATASET_VALUE}>Create dataset</SelectItem>}
          {datasets.length === 0
            ? !onCreateDataset && (
                <Txt as="p" variant="body" tone="muted" className="px-2 py-4 text-center">
                  No datasets available
                </Txt>
              )
            : datasets.map(dataset => (
                <SelectItem key={dataset.id} value={dataset.id}>
                  {dataset.name}
                </SelectItem>
              ))}
        </SelectContent>
      </Select>
    </Field>
  );
}

export const CREATE_DATASET_VALUE = '__create-dataset__';

/** The dataset field while the host loads the datasets. */
export function DatasetPickerSkeleton() {
  return (
    <Field>
      <FieldLabel required>Dataset</FieldLabel>
      <Select value={null} disabled>
        <SelectTrigger>
          <SelectValue placeholder="Loading datasets..." />
        </SelectTrigger>
      </Select>
    </Field>
  );
}
