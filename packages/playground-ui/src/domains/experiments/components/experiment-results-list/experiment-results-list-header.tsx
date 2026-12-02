import { Fragment } from 'react';
import { useExperimentResultsList } from './experiment-results-list-context';
import type { ExperimentResultsListSelection } from './experiment-results-list-types';
import { DataList } from '@/ds/components/DataList';

function selectAllState(selectedCount: number, total: number): boolean | 'indeterminate' {
  if (selectedCount === 0) return false;
  return selectedCount === total ? true : 'indeterminate';
}

function SelectAllCell({ selection }: { selection: ExperimentResultsListSelection }) {
  const { results } = useExperimentResultsList();
  const { selectedIds, onToggleAll } = selection;
  if (!onToggleAll) return <DataList.TopCell>&nbsp;</DataList.TopCell>;
  const selectedCount = results.filter(result => selectedIds.has(result.id)).length;
  return (
    <DataList.TopSelectCell
      checked={selectAllState(selectedCount, results.length)}
      onToggle={onToggleAll}
      aria-label="Select all"
    />
  );
}

/** The column headers, after a select-all checkbox when the rows are selectable. */
export function ExperimentResultsListHeader() {
  const { columns, selection } = useExperimentResultsList();
  const headers = columns.map(column => <Fragment key={column.key}>{column.header}</Fragment>);
  if (!selection) return <DataList.Top>{headers}</DataList.Top>;
  return (
    <DataList.Top hasLeadingCell>
      <SelectAllCell selection={selection} />
      <DataList.TopCells colStart={2}>{headers}</DataList.TopCells>
    </DataList.Top>
  );
}
