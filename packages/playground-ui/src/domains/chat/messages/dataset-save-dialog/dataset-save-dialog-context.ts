import { createContext, useContext } from 'react';

export interface DatasetSaveDialogContextValue {
  /** Closes the dialog, e.g. once the item is saved. */
  close: () => void;
  /** The host is saving the item. */
  pending: boolean;
}

export const DatasetSaveDialogContext = createContext<DatasetSaveDialogContextValue | null>(null);

export function useDatasetSaveDialogContext() {
  const ctx = useContext(DatasetSaveDialogContext);
  if (!ctx) throw new Error('DatasetSaveDialog parts must be rendered inside DatasetSaveDialog');
  return ctx;
}
