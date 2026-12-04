import { LogsListViewLoadingMore } from './logs-list-view-loading-more';
import { LogsListViewNextPage } from './logs-list-view-next-page';
import { LogsListViewRoot } from './logs-list-view-root';
import { LogsListViewSkeleton } from './logs-list-view-skeleton';

/**
 * The logs list as a compound component that never fetches and takes no loading flag. The host loads the logs
 * (`useLogs`) and picks each part. A new query shows the skeleton, so the list mounts again at the top.
 *
 * @example
 * if (logs.isLoading) return <LogsListView.Skeleton />;
 *
 * <LogsListView
 *   logs={logs.data ?? []}
 *   logIdMap={logIdMap}
 *   onLogClick={handleLogClick}
 *   footer={
 *     logs.isFetchingNextPage ? (
 *       <LogsListView.LoadingMore setEndOfListElement={logs.setEndOfListElement} />
 *     ) : (
 *       <LogsListView.NextPage setEndOfListElement={logs.setEndOfListElement} />
 *     )
 *   }
 * />
 */
export const LogsListView = Object.assign(LogsListViewRoot, {
  Skeleton: LogsListViewSkeleton,
  NextPage: LogsListViewNextPage,
  LoadingMore: LogsListViewLoadingMore,
});

export type { LogsListViewProps } from './logs-list-view-root';
export { LogsListViewSkeleton };
