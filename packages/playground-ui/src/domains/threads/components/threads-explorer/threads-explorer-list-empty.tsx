import { useThreadsExplorer } from './threads-explorer-context';
import { TracesListEmpty } from '@/domains/traces/components/traces-list/traces-list-empty';

/** Says no thread is listed, naming the filters when they narrow the list. */
export function ThreadsExplorerListEmpty() {
  const { filters } = useThreadsExplorer();
  return (
    <TracesListEmpty
      message={filters.filtersApplied ? 'No threads found for applied filters' : 'No threads found yet'}
    />
  );
}
