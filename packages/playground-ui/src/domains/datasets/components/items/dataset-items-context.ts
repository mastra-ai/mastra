import type { DatasetItem } from '@mastra/client-js';
import { createContext, useContext } from 'react';
import type { ItemSelectionState } from '../../hooks/use-item-selection';

export type DatasetItemsContextValue = {
  /** The listed items, in display order. */
  items: DatasetItem[];
  /** The checked items, kept by the host (`useItemSelection`) so it can clear them once an action is done. */
  selection: ItemSelectionState;
  /** Names the exported files. */
  datasetName: string;
};

export const DatasetItemsContext = createContext<DatasetItemsContextValue | undefined>(undefined);

export function useDatasetItemsContext(): DatasetItemsContextValue {
  const context = useContext(DatasetItemsContext);
  if (!context) throw new Error('DatasetItems parts must be rendered inside <DatasetItems>.');
  return context;
}

/** The checked items, in list order. */
export const checkedItems = ({ items, selection }: Pick<DatasetItemsContextValue, 'items' | 'selection'>) =>
  items.filter(item => selection.selectedIds.has(item.id));
