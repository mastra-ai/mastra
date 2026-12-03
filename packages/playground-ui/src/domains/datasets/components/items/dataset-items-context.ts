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
  /**
   * The checked items: the listed ones in list order, then those a search hides, as they were listed when the
   * user checked items. The selection menu's actions act on all of them.
   */
  checkedItems: DatasetItem[];
};

export const DatasetItemsContext = createContext<DatasetItemsContextValue | undefined>(undefined);

export function useDatasetItemsContext(): DatasetItemsContextValue {
  const context = useContext(DatasetItemsContext);
  if (!context) throw new Error('DatasetItems parts must be rendered inside <DatasetItems>.');
  return context;
}

/** The checked items: the listed ones in list order, then the hidden ones from `seenItems`. */
export function checkedItemsOf(
  items: DatasetItem[],
  selectedIds: ReadonlySet<string>,
  seenItems: ReadonlyMap<string, DatasetItem>,
): DatasetItem[] {
  const listedIds = new Set(items.map(item => item.id));
  const listed = items.filter(item => selectedIds.has(item.id));
  const hidden = [...selectedIds].filter(id => !listedIds.has(id)).flatMap(id => seenItems.get(id) ?? []);
  return [...listed, ...hidden];
}
