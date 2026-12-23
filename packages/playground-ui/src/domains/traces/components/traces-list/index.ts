import { TracesListEmpty } from './traces-list-empty';
import { TracesListHeader } from './traces-list-header';
import { TracesListLoadMore } from './traces-list-load-more';
import { TracesListLoadMoreError } from './traces-list-load-more-error';
import { TracesListLoadingMore } from './traces-list-loading-more';
import { TracesListRoot } from './traces-list-root';
import { TracesListRows } from './traces-list-rows';
import { TracesListSkeleton } from './traces-list-skeleton';

/**
 * A virtualized list of traces, spans or threads, composed from its parts. The root takes the rows and the
 * columns; each part takes only what it draws. A column is defined once (`{ key, width, header, cell }`) and
 * both the header and the rows read it, so a host adds or replaces one by editing the array.
 *
 * @example
 * const columns = [...traceListColumns(preferences), myColumn];
 *
 * <TracesList rows={rows} columns={columns} listId="all-traces">
 *   <TracesList.Header sort={sort} onSortChange={setSort} />
 *   <TracesList.Empty message="No traces found yet" />
 *   <TracesList.Rows isFeatured={row => row.traceId === openTraceId} onRowClick={openTrace} />
 *   {hasNextPage && <TracesList.LoadMore onLoadMore={fetchNextPage} />}
 * </TracesList>
 */
export const TracesList = Object.assign(TracesListRoot, {
  Header: TracesListHeader,
  Empty: TracesListEmpty,
  Rows: TracesListRows,
  Skeleton: TracesListSkeleton,
  LoadMore: TracesListLoadMore,
  LoadMoreError: TracesListLoadMoreError,
  LoadingMore: TracesListLoadingMore,
});

export type { TracesListProps } from './traces-list-root';
export type { TracesListHeaderProps } from './traces-list-header';
export type { TracesListEmptyProps } from './traces-list-empty';
export type { TracesListRowsProps } from './traces-list-rows';
export type { TracesListSkeletonProps } from './traces-list-skeleton';
export type { TracesListLoadMoreProps } from './traces-list-load-more';
export type { TracesListLoadMoreErrorProps } from './traces-list-load-more-error';
export type { TracesListLoadingMoreProps } from './traces-list-loading-more';
export type { TracesListColumn } from './traces-list-column';
export { spanListColumns, threadListColumns, traceListColumns } from './trace-list-column-sets';
export * as TRACE_LIST_COLUMNS from './trace-list-column-defs';
export type { TracesListErrorRow, TracesListSort, TracesListSortField, TracesListViewTrace } from './traces-list-types';
