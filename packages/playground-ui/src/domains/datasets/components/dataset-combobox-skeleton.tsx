'use client';

import { Combobox } from '@/ds/components/Combobox';
import type { ComboboxPickerProps } from '@/ds/components/Combobox';

/** The dataset picker while the host loads the datasets. */
export function DatasetComboboxSkeleton(trigger: ComboboxPickerProps) {
  return <Combobox {...trigger} options={[]} placeholder="Loading datasets..." disabled />;
}
