'use client';

import type { PickerTriggerProps } from './picker-trigger-props';
import { Combobox } from '@/ds/components/Combobox';

/** The dataset picker while the host loads the datasets. */
export function DatasetComboboxSkeleton(trigger: PickerTriggerProps) {
  return <Combobox {...trigger} options={[]} placeholder="Loading datasets..." disabled />;
}
