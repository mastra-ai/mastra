'use client';

import type { PickerTriggerProps } from './picker-trigger-props';
import { Combobox } from '@/ds/components/Combobox';

/** The dataset picker when the datasets failed to load. */
export function DatasetComboboxError(trigger: PickerTriggerProps) {
  return <Combobox {...trigger} options={[]} placeholder="Datasets unavailable" disabled />;
}
