'use client';

import { Combobox } from '@/ds/components/Combobox';
import type { ComboboxPickerProps } from '@/ds/components/Combobox';

/** The version picker when the versions failed to load. */
export function DatasetVersionsError({ size = 'md', ...trigger }: ComboboxPickerProps) {
  return <Combobox {...trigger} size={size} options={[]} placeholder="Versions unavailable" disabled />;
}
