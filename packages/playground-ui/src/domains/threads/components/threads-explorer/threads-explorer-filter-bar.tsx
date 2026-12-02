import { ThreadsFilterBar } from '../threads-filter-bar';
import type { ThreadsFilterBarProps } from '../threads-filter-bar';
import { useThreadsExplorer } from './threads-explorer-context';

export type ThreadsExplorerFilterBarProps = Pick<ThreadsFilterBarProps, 'fields' | 'minDate'>;

/** The threads filter bar over the explorer's filters: the time range plus the fields the host offers. */
export function ThreadsExplorerFilterBar(props: ThreadsExplorerFilterBarProps) {
  const { filters } = useThreadsExplorer();
  return (
    <ThreadsFilterBar
      {...props}
      datePreset={filters.datePreset}
      dateFrom={filters.dateFrom}
      dateTo={filters.dateTo}
      tokens={filters.tokens}
      groups={filters.groups}
      onDatePresetChange={filters.onDatePresetChange}
      onDateChange={filters.onDateChange}
      onDateRangeChange={filters.onDateRangeChange}
      onFiltersChange={filters.onFiltersChange}
    />
  );
}
