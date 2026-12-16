'use client';

import { Combobox } from '@/ds/components/Combobox';
import type { ComboboxPickerProps } from '@/ds/components/Combobox';

/** The dataset picker when the datasets failed to load. */
export function DatasetComboboxError(trigger: ComboboxPickerProps) {
  return <Combobox {...trigger} options={[]} placeholder="Datasets unavailable" disabled />;
}
