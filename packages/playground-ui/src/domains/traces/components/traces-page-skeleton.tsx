import { DEFAULT_TRACE_COLUMN_PREFERENCES } from '../trace-list-columns';
import type { TraceColumnPreferences } from '../trace-list-columns';
import { traceListColumns } from './traces-list/trace-list-column-sets';
import { TracesListSkeleton } from './traces-list/traces-list-skeleton';
import { Skeleton } from '@/ds/components/Skeleton';

export type TracesPageSkeletonProps = {
  columnPreferences?: TraceColumnPreferences;
};

/**
 * Page-level placeholder shown while filter-field discovery is pending. Pills sized like the
 * toolbar controls (time range and filter input, then columns menu and auto-refresh) stand in
 * for the action row, spaced from the list as the action row is; the list itself is the one the
 * explorer draws while its first page loads, with its real column headers.
 */
export function TracesPageSkeleton({ columnPreferences = DEFAULT_TRACE_COLUMN_PREFERENCES }: TracesPageSkeletonProps) {
  const columns = traceListColumns(columnPreferences);
  return (
    <div
      className="flex h-full min-h-0 flex-col gap-4"
      role="status"
      aria-label="Loading traces"
      data-testid="traces-page-skeleton"
    >
      <div className="flex min-h-control-md flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <Skeleton className="h-control-sm w-38 rounded-full" />
          <Skeleton className="h-control-sm w-48 rounded-full" />
        </div>
        <div className="flex items-center gap-8">
          <Skeleton className="h-control-sm w-24 rounded-full" />
          <Skeleton className="h-control-sm w-20 rounded-full" />
        </div>
      </div>
      {/* The list's own headers over loading rows, as the explorer draws it once the toolbar is up. */}
      <TracesListSkeleton columns={columns} listId="traces-page-skeleton" label="Loading traces" />
    </div>
  );
}
