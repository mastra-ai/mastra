'use client';

import type { PickerTriggerProps } from './picker-trigger-props';
import { Combobox } from '@/ds/components/Combobox';

/** The version picker while the host loads the versions. */
export function DatasetVersionsSkeleton({ size = 'md', ...trigger }: PickerTriggerProps) {
  return <Combobox {...trigger} size={size} options={[]} placeholder="Loading versions..." disabled />;
}
