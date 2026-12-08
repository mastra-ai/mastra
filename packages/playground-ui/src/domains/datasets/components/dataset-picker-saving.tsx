'use client';

import type { ReactNode } from 'react';
import { SavingContext } from './dataset-picker-saving-context';

/** Holds a dataset picker still while the item it picks for saves. */
export function DatasetPickerSaving({ saving, children }: { saving: boolean; children: ReactNode }) {
  return <SavingContext.Provider value={saving}>{children}</SavingContext.Provider>;
}
