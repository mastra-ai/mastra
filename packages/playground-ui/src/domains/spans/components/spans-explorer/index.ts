import {
  SpansExplorerBody,
  SpansExplorerColumnsMenu,
  SpansExplorerFilterBar,
  SpansExplorerHistogram,
  SpansExplorerHistogramError,
  SpansExplorerHistogramSkeleton,
  SpansExplorerList,
  SpansExplorerListError,
  SpansExplorerListSkeleton,
  SpansExplorerLoadMore,
  SpansExplorerLoadingMore,
} from './spans-explorer-parts';
import { SpansExplorerRoot } from './spans-explorer-root';

/**
 * The spans page as a compound component that never fetches and takes no loading or error flag. The host
 * loads the store's capabilities, the spans (`useSpansListSource` with `useSpansListRequest(…).query`),
 * the filter fields (`useSpansFilterBarFields`), the counts (`useSpansHistogramQuery`) and the columns
 * picker's support (`useColumnsMenuSupport`), and renders each part's skeleton or error until its
 * records arrive.
 *
 * @example
 * <SpansExplorer capabilities={capabilities} filters={filters} columns={columns} onColumnsChange={setColumns}
 *   selection={selection} onSelectionChange={setSelection} spans={list.spans}>
 *   <SpansExplorer.Body
 *     toolbar={<SpansExplorer.FilterBar fields={fields} />}
 *     chart={<SpansHistogram />}
 *     fallback={list.error && <SpansExplorer.ListError error={list.error} />}
 *   >
 *     {list.isLoading ? <SpansExplorer.ListSkeleton /> : <SpansExplorer.List />}
 *   </SpansExplorer.Body>
 * </SpansExplorer>
 *
 * // The chart calls its own data hook and picks its state.
 * function SpansHistogram() {
 *   const { data, isLoading, error } = useSpansHistogramQuery({ timeRange, where });
 *   if (isLoading) return <SpansExplorer.HistogramSkeleton />;
 *   if (error) return <SpansExplorer.HistogramError />;
 *   if (!data) return null;
 *   return <SpansExplorer.Histogram data={data} />;
 * }
 */
export const SpansExplorer = Object.assign(SpansExplorerRoot, {
  Body: SpansExplorerBody,
  FilterBar: SpansExplorerFilterBar,
  ColumnsMenu: SpansExplorerColumnsMenu,
  Histogram: SpansExplorerHistogram,
  HistogramSkeleton: SpansExplorerHistogramSkeleton,
  HistogramError: SpansExplorerHistogramError,
  List: SpansExplorerList,
  ListSkeleton: SpansExplorerListSkeleton,
  ListError: SpansExplorerListError,
  LoadMore: SpansExplorerLoadMore,
  LoadingMore: SpansExplorerLoadingMore,
});

export { useSpansExplorer } from './spans-explorer-context';
export type { SpansExplorerContextValue } from './spans-explorer-context';
export type { SpansExplorerRootProps } from './spans-explorer-root';
export type {
  SpansExplorerBodyProps,
  SpansExplorerFilterBarProps,
  SpansExplorerHistogramProps,
  SpansExplorerListProps,
} from './spans-explorer-parts';
