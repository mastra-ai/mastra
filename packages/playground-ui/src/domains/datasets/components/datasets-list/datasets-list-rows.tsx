import type { DatasetRecord } from '@mastra/client-js';
import type { ReactNode } from 'react';
import { DatasetCells } from './dataset-cells';
import { DatasetsListRowModeContext, useDatasetsList } from './datasets-list-context';
import { DatasetsListNavigatingRow } from './datasets-list-navigating-row';
import { DataList } from '@/ds/components/DataList';

export interface DatasetsListRowsProps {
  /**
   * The Experiments cell of a row: `DatasetsList.ExperimentsSummary` once the host has the experiments,
   * `DatasetsList.ExperimentsSummarySkeleton` while it loads them, `DatasetsList.ExperimentsSummaryError` when they failed.
   */
  summary: (dataset: DatasetRecord) => ReactNode;
  /** Rows call this instead of navigating to the dataset page (e.g. to open a side panel). */
  onSelectDataset?: (dataset: DatasetRecord) => void;
  /** Highlights the row of this dataset; only meaningful with `onSelectDataset`. */
  selectedDatasetId?: string;
}

/** The listed datasets, one row each. */
export function DatasetsListRows({ summary, onSelectDataset, selectedDatasetId }: DatasetsListRowsProps) {
  const { datasets, getRowProps } = useDatasetsList();

  if (onSelectDataset) {
    return (
      <DatasetsListRowModeContext.Provider value="select">
        {datasets.map((dataset, index) => (
          <DataList.RowButton
            key={dataset.id}
            {...getRowProps(index)}
            featured={dataset.id === selectedDatasetId}
            onClick={() => onSelectDataset(dataset)}
          >
            <DatasetCells dataset={dataset} />
            {summary(dataset)}
          </DataList.RowButton>
        ))}
      </DatasetsListRowModeContext.Provider>
    );
  }

  return datasets.map((dataset, index) => (
    <DatasetsListNavigatingRow
      key={dataset.id}
      dataset={dataset}
      rowProps={getRowProps(index)}
      summary={summary(dataset)}
    />
  ));
}
