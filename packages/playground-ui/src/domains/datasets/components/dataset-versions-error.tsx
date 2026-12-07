'use client';

import type { PickerTriggerProps } from './picker-trigger-props';
import { Combobox } from '@/ds/components/Combobox';

/** The version picker when the versions failed to load. */
export function DatasetVersionsError({ size = 'md', ...trigger }: PickerTriggerProps) {
  return <Combobox {...trigger} size={size} options={[]} placeholder="Versions unavailable" disabled />;
}
