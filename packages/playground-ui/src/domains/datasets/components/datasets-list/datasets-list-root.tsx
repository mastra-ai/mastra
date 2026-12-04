import type { DatasetRecord } from '@mastra/client-js';
import type { ReactNode } from 'react';
import { DatasetsListContext } from './datasets-list-context';
import type { DatasetsListContextValue } from './datasets-list-context';
import { DatasetsListHeader } from './datasets-list-header';
import { DATASETS_LIST_COLUMNS } from './helpers';
import { DataList, useDataListKeyboard } from '@/ds/components/DataList';

export type DatasetsListProps = Pick<DatasetsListContextValue, 'sort' | 'onSortChange'> & {
  /** The datasets to list, in order. Narrow them first with `filterDatasets` and `filterByExperiments`. */
  datasets: DatasetRecord[];
  /** Whether arrow-key roving listens on the document. Defaults to `true`. */
  keyboardGlobal?: boolean;
  /** `DatasetsList.Header`, `DatasetsList.Rows`, then the footer the host picks (`NoMatch`, `NextPage`, `LoadingMore`). */
  children: ReactNode;
};

/** The datasets the host loaded, as a sortable list. It never fetches: every part reads the records given here. */
export function DatasetsListRoot({ datasets, sort, onSortChange, keyboardGlobal = true, children }: DatasetsListProps) {
  const { containerRef, getRowProps } = useDataListKeyboard({ count: datasets.length, global: keyboardGlobal });

  return (
    <DatasetsListContext.Provider value={{ datasets, sort, onSortChange, getRowProps }}>
      <DataList columns={DATASETS_LIST_COLUMNS} scrollRef={containerRef}>
        {children}
      </DataList>
    </DatasetsListContext.Provider>
  );
}

export type DatasetsListSkeletonProps = Pick<DatasetsListContextValue, 'sort' | 'onSortChange'>;

/** The list's place while the host loads the first page: the real header over skeleton rows. */
export function DatasetsListSkeleton({ sort, onSortChange }: DatasetsListSkeletonProps) {
  return (
    <DatasetsListRoot datasets={[]} sort={sort} onSortChange={onSortChange}>
      <DatasetsListHeader />
      <DataList.LoadingRows label="Loading datasets" />
    </DatasetsListRoot>
  );
}
