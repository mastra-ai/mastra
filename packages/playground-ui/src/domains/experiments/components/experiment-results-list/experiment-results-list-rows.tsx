import { Fragment } from 'react';
import { useExperimentResultsList } from './experiment-results-list-context';
import type { ExperimentResultsListRowProps } from './experiment-results-list-context';
import type { ExperimentResultsListItem } from './experiment-results-list-types';
import { DataList } from '@/ds/components/DataList';

export interface ExperimentResultsListRowsProps {
  /** Opens (or closes) a result, e.g. in the host's item panel. */
  onResultClick: (result: ExperimentResultsListItem) => void;
  /** Highlights the row of the open result. */
  featuredResultId?: string;
}

function ResultRow({
  result,
  rowProps,
  featured,
  onClick,
}: {
  result: ExperimentResultsListItem;
  rowProps: ExperimentResultsListRowProps;
  featured: boolean;
  onClick: () => void;
}) {
  const { columns, selection } = useExperimentResultsList();
  const row = (
    <DataList.RowButton
      colStart={selection ? 2 : undefined}
      featured={featured}
      variant={result.error ? 'error' : 'default'}
      data-selected={featured || undefined}
      onClick={onClick}
      {...rowProps}
    >
      {columns.map(column => (
        <Fragment key={column.key}>{column.cell(result)}</Fragment>
      ))}
    </DataList.RowButton>
  );
  if (!selection) return row;
  return (
    <DataList.RowWrapper>
      <DataList.SelectCell
        checked={selection.selectedIds.has(result.id)}
        onToggle={() => selection.onToggle(result.id)}
        aria-label={`Select result ${result.itemId}`}
      />
      {row}
    </DataList.RowWrapper>
  );
}

/** One row per listed result, each drawing the composed columns. */
export function ExperimentResultsListRows({ onResultClick, featuredResultId }: ExperimentResultsListRowsProps) {
  const { results, getRowProps } = useExperimentResultsList();
  return results.map((result, index) => (
    <ResultRow
      key={result.id}
      result={result}
      rowProps={getRowProps(index)}
      featured={result.id === featuredResultId}
      onClick={() => onResultClick(result)}
    />
  ));
}
