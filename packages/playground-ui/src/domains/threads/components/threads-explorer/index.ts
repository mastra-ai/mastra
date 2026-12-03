import { ThreadsExplorerBody } from './threads-explorer-body';
import { ThreadsExplorerColumnsMenu } from './threads-explorer-columns-menu';
import { ThreadsExplorerFilterBar } from './threads-explorer-filter-bar';
import { ThreadsExplorerList } from './threads-explorer-list';
import { ThreadsExplorerListEmpty } from './threads-explorer-list-empty';
import { ThreadsExplorerListError } from './threads-explorer-list-error';
import { ThreadsExplorerListHeader } from './threads-explorer-list-header';
import { ThreadsExplorerListRows } from './threads-explorer-list-rows';
import { ThreadsExplorerListSkeleton } from './threads-explorer-list-skeleton';
import { ThreadsExplorerLoadMore } from './threads-explorer-load-more';
import { ThreadsExplorerLoadMoreError } from './threads-explorer-load-more-error';
import { ThreadsExplorerLoadingMore } from './threads-explorer-loading-more';
import { ThreadsExplorerRoot } from './threads-explorer-root';

/**
 * The threads page as a compound component that never fetches and takes no loading or error flag. The host
 * loads the store's capabilities, the threads (`useThreadsListSource(useThreadsListRequest(…))`), the filter
 * fields' suggestions (`useThreadFilterSuggestions`, turned into fields by `useThreadsFilterBarFields`) and the
 * columns picker's support (`useTraceColumnsSupport`), the data hooks from `@mastra/react/hooks/traces`. It
 * renders each part's skeleton or error until its records arrive (`ListError` when the list failed,
 * `LoadMoreError` under the loaded rows when a later page failed). The open thread shows in the host's
 * own drawer (e.g. a `TraceThreadPanelView` around a `ThreadTrace` composition).
 *
 * @example
 * const list = useThreadsListSource(useThreadsListRequest({ filters, capabilities, columns }));
 * const suggestions = useThreadFilterSuggestions();
 * const fields = useThreadsFilterBarFields({ capabilities, suggestions });
 *
 * <ThreadsExplorer capabilities={capabilities} filters={filters} columns={columns} onColumnsChange={setColumns}
 *   selectedThreadId={threadId} onSelectedThreadChange={setThreadId} threads={list.threads}>
 *   <ThreadsExplorer.Body
 *     toolbar={<ThreadsExplorer.FilterBar fields={fields} />}
 *     fallback={list.isError && <ThreadsExplorer.ListError error={list.error} />}
 *   >
 *     {list.isLoading ? (
 *       <ThreadsExplorer.ListSkeleton />
 *     ) : (
 *       <ThreadsExplorer.List>
 *         <ThreadsExplorer.ListHeader />
 *         <ThreadsExplorer.ListEmpty />
 *         <ThreadsExplorer.ListRows />
 *         {footer}
 *       </ThreadsExplorer.List>
 *     )}
 *   </ThreadsExplorer.Body>
 * </ThreadsExplorer>
 */
export const ThreadsExplorer = Object.assign(ThreadsExplorerRoot, {
  Body: ThreadsExplorerBody,
  FilterBar: ThreadsExplorerFilterBar,
  ColumnsMenu: ThreadsExplorerColumnsMenu,
  List: ThreadsExplorerList,
  ListHeader: ThreadsExplorerListHeader,
  ListEmpty: ThreadsExplorerListEmpty,
  ListRows: ThreadsExplorerListRows,
  ListSkeleton: ThreadsExplorerListSkeleton,
  ListError: ThreadsExplorerListError,
  LoadMore: ThreadsExplorerLoadMore,
  LoadMoreError: ThreadsExplorerLoadMoreError,
  LoadingMore: ThreadsExplorerLoadingMore,
});

export { useThreadsExplorer } from './threads-explorer-context';
export type { ThreadsExplorerContextValue } from './threads-explorer-context';
export type { ThreadsExplorerRootProps } from './threads-explorer-root';
export type { ThreadsExplorerBodyProps } from './threads-explorer-body';
export type { ThreadsExplorerFilterBarProps } from './threads-explorer-filter-bar';
export type { ThreadsExplorerListProps } from './threads-explorer-list';
export type { ThreadsExplorerListErrorProps } from './threads-explorer-list-error';
