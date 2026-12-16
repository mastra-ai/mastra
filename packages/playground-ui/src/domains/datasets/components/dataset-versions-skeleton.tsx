'use client';

import { Combobox } from '@/ds/components/Combobox';
import type { ComboboxPickerProps } from '@/ds/components/Combobox';

/** The version picker while the host loads the versions. */
export function DatasetVersionsSkeleton({ size = 'md', ...trigger }: ComboboxPickerProps) {
  return <Combobox {...trigger} size={size} options={[]} placeholder="Loading versions..." disabled />;
}
