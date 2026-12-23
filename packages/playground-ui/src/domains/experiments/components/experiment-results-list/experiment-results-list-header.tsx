import { Fragment } from 'react';
import { useExperimentResultsList } from './experiment-results-list-context';
import { ExperimentResultsListSelectAllCell } from './experiment-results-list-select-all-cell';
import { DataList } from '@/ds/components/DataList';

/** The column headers, after a select-all checkbox when the rows are selectable. */
export function ExperimentResultsListHeader() {
  const { columns, selection } = useExperimentResultsList();
  const headers = columns.map(column => <Fragment key={column.key}>{column.header}</Fragment>);
  if (!selection) return <DataList.Top>{headers}</DataList.Top>;
  return (
    <DataList.Top hasLeadingCell>
      <ExperimentResultsListSelectAllCell selection={selection} />
      <DataList.TopCells colStart={2}>{headers}</DataList.TopCells>
    </DataList.Top>
  );
}
