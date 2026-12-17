import type { DatasetRecord } from '@mastra/client-js';
import { createContext, useContext } from 'react';
import type { useDataListKeyboard } from '@/ds/components/DataList';
import type { ListSort } from '@/lib/sort/sort-by';

export type DatasetsSortKey = 'name' | 'updatedAt';

export type DatasetsListRowProps = ReturnType<ReturnType<typeof useDataListKeyboard>['getRowProps']>;

export type DatasetsListContextValue = {
  /** The listed datasets, in display order. */
  datasets: DatasetRecord[];
  sort?: ListSort<DatasetsSortKey>;
  onSortChange?: (direction: 'asc' | 'desc', key: DatasetsSortKey) => void;
  getRowProps: (index: number) => DatasetsListRowProps;
};

export const DatasetsListContext = createContext<DatasetsListContextValue | undefined>(undefined);

export function useDatasetsList(): DatasetsListContextValue {
  const context = useContext(DatasetsListContext);
  if (!context) throw new Error('DatasetsList parts must be rendered inside <DatasetsList>.');
  return context;
}

/** Whether the row a part renders in selects its dataset (a button) instead of navigating to it (a link). */
export const DatasetsListRowModeContext = createContext<'navigate' | 'select'>('navigate');
