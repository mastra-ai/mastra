import { Fragment } from 'react';
import type { ExperimentResultsListRowProps } from './experiment-results-list-context';
import { useExperimentResultsList } from './experiment-results-list-context';
import type { ExperimentResultsListItem } from './experiment-results-list-types';
import { DataList } from '@/ds/components/DataList';

export function ExperimentResultsListRow({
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
