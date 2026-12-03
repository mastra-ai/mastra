import type { DatasetItem } from '@mastra/client-js';
import { useState } from 'react';
import type { ReactNode } from 'react';
import type { ItemSelectionState } from '../../hooks/use-item-selection';
import { checkedItemsOf, DatasetItemsContext } from './dataset-items-context';
import type { DatasetItemsContextValue } from './dataset-items-context';

export type DatasetItemsProps = Pick<DatasetItemsContextValue, 'items' | 'selection' | 'datasetName'> & {
  /** The parts reading the items: usually a `DatasetItemsLayout` holding the toolbar and the list. */
  children: ReactNode;
};

/**
 * The items of a dataset the host loaded. It renders no markup: its parts read the items and the selection.
 * It keeps the records of the items listed whenever the user checks items, so an item a search hides later
 * still reaches the selection menu's actions.
 */
export function DatasetItemsRoot({ items, selection, datasetName, children }: DatasetItemsProps) {
  const [seenItems, setSeenItems] = useState<ReadonlyMap<string, DatasetItem>>(new Map());
  const rememberListedItems = () =>
    setSeenItems(current => new Map([...current, ...items.map(item => [item.id, item] as const)]));
  const trackedSelection: ItemSelectionState = {
    ...selection,
    toggle: (id, shiftKey, allIds) => {
      rememberListedItems();
      selection.toggle(id, shiftKey, allIds);
    },
    selectAll: ids => {
      rememberListedItems();
      selection.selectAll(ids);
    },
  };
  const checkedItems = checkedItemsOf(items, selection.selectedIds, seenItems);

  return (
    <DatasetItemsContext.Provider value={{ items, selection: trackedSelection, datasetName, checkedItems }}>
      {children}
    </DatasetItemsContext.Provider>
  );
}
