import { TracesListHeader } from '../traces-list/traces-list-header';
import type { TracesSortField } from './traces-explorer-actions';
import { useTracesConfig, useTracesList } from './traces-explorer-context';
import { useTracesFilterBar } from './use-traces-filter-bar';

/** The list's column headers, sorted the explorer's way, with an `is <value>` filter on custom columns. */
export function TracesExplorerListHeader() {
  const { withTimeToFirstChunkSort, withTimeToFirstTokenSort } = useTracesConfig();
  const { sort, onSortChange } = useTracesList();
  const { onFilterByField } = useTracesFilterBar();
  const sortableFields: TracesSortField[] = ['startedAt'];
  if (withTimeToFirstChunkSort) sortableFields.push('timeToFirstChunkMs');
  if (withTimeToFirstTokenSort) sortableFields.push('timeToFirstTokenMs');
  return (
    <TracesListHeader
      sort={sort}
      sortableFields={sortableFields}
      onSortChange={onSortChange}
      onFilterByField={onFilterByField}
    />
  );
}
