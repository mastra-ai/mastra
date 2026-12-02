import { TracesListHeader } from '../../../traces/components/traces-list/traces-list-header';
import { useSpansExplorer } from './spans-explorer-context';

/** The list's column headers, sorted the explorer's way. */
export function SpansExplorerListHeader() {
  const { filters, sort, sortableFields } = useSpansExplorer();
  return <TracesListHeader sort={sort} sortableFields={sortableFields} onSortChange={filters.setSort} />;
}
