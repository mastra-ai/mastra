import { THREADS_LIST_ID, useThreadsExplorer } from './threads-explorer-context';
import { TracesListView } from '@/domains/traces/components/traces-list-view';
import type { TracesListViewProps, TracesListViewTrace } from '@/domains/traces/components/traces-list-view';

export type ThreadsExplorerListProps = Pick<TracesListViewProps, 'footer'>;

/** The listed threads, sortable by start time, with the open one featured. Renders nothing until the host has threads. */
export function ThreadsExplorerList({ footer }: ThreadsExplorerListProps) {
  const { rows, filters, displayedColumns, selectedThreadId, onSelectedThreadChange } = useThreadsExplorer();
  if (!rows) return null;

  const selectedRow = rows.find(row => row.threadId === selectedThreadId);
  // The host's drawer is modal, so the list behind it cannot be clicked while a thread is open.
  const handleThreadClick = (row: TracesListViewTrace) => {
    if (row.threadId) onSelectedThreadChange(row.threadId);
  };

  return (
    <TracesListView
      listId={THREADS_LIST_ID}
      columnPreferences={displayedColumns}
      outcomeColumn={false}
      traces={rows}
      footer={footer}
      filtersApplied={filters.filtersApplied}
      resource="threads"
      sort={filters.sort}
      onSortChange={next => filters.setSort({ field: 'startedAt', direction: next.direction })}
      featuredTraceId={selectedRow?.traceId}
      onTraceClick={handleThreadClick}
    />
  );
}
