import type { DatasetRecord } from '@mastra/client-js';
import { useRef } from 'react';
import type { ReactNode, SyntheticEvent } from 'react';
import { DatasetsListRowModeContext, useDatasetsList } from './datasets-list-context';
import type { DatasetsListRowProps } from './datasets-list-context';
import { DatasetsListTagsCell } from './datasets-list-tags-cell';
import { DataList } from '@/ds/components/DataList';
import { useLinkComponent } from '@/lib/framework';
import { formatDate } from '@/utils/date-format';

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

const stopPropagation = (event: SyntheticEvent) => event.stopPropagation();

function DatasetCells({ dataset }: { dataset: DatasetRecord }) {
  return (
    <>
      <DataList.NameCell>{dataset.name}</DataList.NameCell>
      <DatasetsListTagsCell tags={dataset.tags} />
      <DataList.TextCell>v{dataset.version ?? 1}</DataList.TextCell>
      <DataList.TextCell>{formatDate(dataset.updatedAt, 'date-time') ?? '—'}</DataList.TextCell>
    </>
  );
}

/**
 * The wrapper owns focus, roving and activation so the whole row navigates; the link and the summary's own
 * link stop propagation to avoid a double activation.
 */
function NavigatingRow({
  dataset,
  rowProps,
  summary,
}: {
  dataset: DatasetRecord;
  rowProps: DatasetsListRowProps;
  summary: ReactNode;
}) {
  const { paths, Link } = useLinkComponent();
  const linkRef = useRef<HTMLAnchorElement>(null);

  return (
    <DataList.RowWrapper {...rowProps} onSelectRow={() => linkRef.current?.click()}>
      <DataList.RowLink
        ref={linkRef}
        colEnd={-2}
        to={paths.datasetLink(dataset.id)}
        LinkComponent={Link}
        tabIndex={-1}
        onClick={stopPropagation}
      >
        <DatasetCells dataset={dataset} />
      </DataList.RowLink>
      {summary}
    </DataList.RowWrapper>
  );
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
    <NavigatingRow key={dataset.id} dataset={dataset} rowProps={getRowProps(index)} summary={summary(dataset)} />
  ));
}
