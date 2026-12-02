import { ThreadsExplorerBody } from './threads-explorer-body';
import { ThreadsExplorerColumnsMenu } from './threads-explorer-columns-menu';
import { ThreadsExplorerFilterBar } from './threads-explorer-filter-bar';
import { ThreadsExplorerList } from './threads-explorer-list';
import { ThreadsExplorerListError } from './threads-explorer-list-error';
import { ThreadsExplorerListSkeleton } from './threads-explorer-list-skeleton';
import { ThreadsExplorerLoadMore } from './threads-explorer-load-more';
import { ThreadsExplorerLoadingMore } from './threads-explorer-loading-more';
import { ThreadsExplorerRoot } from './threads-explorer-root';
import { ThreadsExplorerSavedViews } from './threads-explorer-saved-views';

/**
 * The threads page as a compound component that never fetches and takes no loading or error flag. The host
 * loads the store's capabilities, the threads (`useThreadsListSource` with `buildThreadsListQuery(…)`), the
 * filter fields (`useThreadsFilterBarFields`), the columns picker's support (`useColumnsMenuSupport`) and
 * the saved views (`useObservabilitySavedViews`), and renders each part's skeleton or error until its
 * records arrive. The open thread shows in the host's own drawer.
 *
 * @example
 * const list = useThreadsListSource({ query: buildThreadsListQuery(filters, resolveThreadsSupport(capabilities)), … });
 * // A refresh in flight waits: a next-page request would cancel it.
 * const footer = list.isFetchingNextPage ? (
 *   <ThreadsExplorer.LoadingMore />
 * ) : (
 *   list.hasNextPage && !list.isFetching && <ThreadsExplorer.LoadMore onLoadMore={list.fetchNextPage} />
 * );
 *
 * <ThreadsExplorer capabilities={capabilities} filters={filters} columns={columns} onColumnsChange={setColumns}
 *   selectedThreadId={threadId} onSelectedThreadChange={setThreadId} threads={list.threads}>
 *   <ThreadsExplorer.Body
 *     toolbar={<ThreadsExplorer.FilterBar fields={fields} />}
 *     fallback={list.isError && <ThreadsExplorer.ListError error={list.error} />}
 *   >
 *     {list.isLoading ? <ThreadsExplorer.ListSkeleton /> : <ThreadsExplorer.List footer={footer} />}
 *   </ThreadsExplorer.Body>
 * </ThreadsExplorer>
 */
export const ThreadsExplorer = Object.assign(ThreadsExplorerRoot, {
  Body: ThreadsExplorerBody,
  SavedViews: ThreadsExplorerSavedViews,
  FilterBar: ThreadsExplorerFilterBar,
  ColumnsMenu: ThreadsExplorerColumnsMenu,
  List: ThreadsExplorerList,
  ListSkeleton: ThreadsExplorerListSkeleton,
  ListError: ThreadsExplorerListError,
  LoadMore: ThreadsExplorerLoadMore,
  LoadingMore: ThreadsExplorerLoadingMore,
});

export { useThreadsExplorer } from './threads-explorer-context';
export type { ThreadsExplorerContextValue } from './threads-explorer-context';
export type { ThreadsExplorerRootProps } from './threads-explorer-root';
export type { ThreadsExplorerBodyProps } from './threads-explorer-body';
export type { ThreadsExplorerColumnsMenuProps } from './threads-explorer-columns-menu';
export type { ThreadsExplorerFilterBarProps } from './threads-explorer-filter-bar';
export type { ThreadsExplorerListProps } from './threads-explorer-list';
export type { ThreadsExplorerListErrorProps } from './threads-explorer-list-error';
export type { ThreadsExplorerSavedViewsProps } from './threads-explorer-saved-views';
