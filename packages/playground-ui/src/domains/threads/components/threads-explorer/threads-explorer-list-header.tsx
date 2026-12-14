import { useThreadsExplorer } from './threads-explorer-context';
import { TracesListHeader } from '@/domains/traces/components/traces-list/traces-list-header';

/** The list's column headers: Start flips the order, the only one threads run in. */
export function ThreadsExplorerListHeader() {
  const { filters, sort } = useThreadsExplorer();
  return (
    <TracesListHeader
      sort={sort}
      onSortChange={next => filters.setSort({ field: 'startedAt', direction: next.direction })}
    />
  );
}
