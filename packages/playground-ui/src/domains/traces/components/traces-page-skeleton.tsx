import { DEFAULT_TRACE_COLUMN_PREFERENCES } from '../trace-list-columns';
import type { TraceColumnPreferences } from '../trace-list-columns';
import { tracesListIdForScope } from './traces-explorer/traces-explorer-support';
import { traceListColumns } from './traces-list/trace-list-column-sets';
import { TracesListSkeleton } from './traces-list/traces-list-skeleton';
import { Skeleton } from '@/ds/components/Skeleton';

export type TracesPageSkeletonProps = {
  columnPreferences?: TraceColumnPreferences;
  /** The list's id, so the labels take the column order saved for it. Defaults to the traces page's. */
  listId?: string;
};

/**
 * Page-level placeholder shown while filter-field discovery is pending. Pills sized like the
 * toolbar controls (time range and filter input, then columns menu and auto-refresh) stand in
 * for the action row, spaced from the list skeleton as the action row is from the list.
 */
export function TracesPageSkeleton({
  columnPreferences = DEFAULT_TRACE_COLUMN_PREFERENCES,
  listId = tracesListIdForScope(),
}: TracesPageSkeletonProps) {
  return (
    <div className="flex h-full min-h-0 flex-col gap-4" data-testid="traces-page-skeleton">
      <div className="flex min-h-control-md flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          <Skeleton shape="pill" className="h-control-sm w-38" />
          <Skeleton shape="pill" className="h-control-sm w-48" />
        </div>
        <div className="flex items-center gap-8">
          <Skeleton shape="pill" className="h-control-sm w-24" />
          <Skeleton shape="pill" className="h-control-sm w-20" />
        </div>
      </div>
      <TracesListSkeleton listId={listId} columns={traceListColumns(columnPreferences)} label="Loading traces" />
    </div>
  );
}
