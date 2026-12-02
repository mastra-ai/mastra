import type { ReactNode } from 'react';
import { DatasetItemsContext } from './dataset-items-context';
import type { DatasetItemsContextValue } from './dataset-items-context';

export type DatasetItemsProps = DatasetItemsContextValue & {
  /** The parts reading the items: usually a `DatasetItemsLayout` holding the toolbar and the list. */
  children: ReactNode;
};

/** The items of a dataset the host loaded. It renders no markup: its parts read the items and the selection. */
export function DatasetItemsRoot({ items, selection, datasetName, children }: DatasetItemsProps) {
  return (
    <DatasetItemsContext.Provider value={{ items, selection, datasetName }}>{children}</DatasetItemsContext.Provider>
  );
}
