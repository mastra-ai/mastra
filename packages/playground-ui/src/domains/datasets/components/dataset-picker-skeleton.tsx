'use client';

import { Field, FieldLabel } from '@/ds/components/Field';
import { Select, SelectTrigger, SelectValue } from '@/ds/components/Select';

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
