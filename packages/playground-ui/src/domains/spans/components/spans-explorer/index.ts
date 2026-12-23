import { SpansExplorerList } from './spans-explorer-list';
import { SpansExplorerListEmpty } from './spans-explorer-list-empty';
import { SpansExplorerListHeader } from './spans-explorer-list-header';
import { SpansExplorerListRows } from './spans-explorer-list-rows';
import { SpansExplorerLoadMoreError } from './spans-explorer-load-more-error';
import {
  SpansExplorerBody,
  SpansExplorerColumnsMenu,
  SpansExplorerFilterBar,
  SpansExplorerHistogram,
  SpansExplorerHistogramError,
  SpansExplorerHistogramSkeleton,
  SpansExplorerListError,
  SpansExplorerListSkeleton,
  SpansExplorerLoadMore,
  SpansExplorerLoadingMore,
} from './spans-explorer-parts';
import { SpansExplorerRoot } from './spans-explorer-root';
import { ObservabilityHistogramUpdating } from '@/domains/observability/components/observability-histogram';

/**
 * The spans page as a compound component that never fetches and takes no loading or error flag. The host
 * loads, through the hooks of `@mastra/react/hooks/traces`, the store's capabilities, the spans
 * (`useSpansListSource` with `useSpansListRequest(…).query`), the filter suggestions (`useSpanFilterSuggestions`,
 * turned into fields by `useSpansFilterBarFields`), the counts (`useSpansHistogram` with
 * `useSpansHistogramRequest(…)`) and the columns picker's support (`useTraceColumnsSupport`), and renders each
 * part's skeleton or error until its records arrive.
 *
 * @example
 * <SpansExplorer capabilities={capabilities} filters={filters} columns={columns} onColumnsChange={setColumns}
 *   selection={selection} onSelectionChange={setSelection} spans={list.spans}>
 *   <SpansExplorer.Body
 *     toolbar={<SpansExplorer.FilterBar fields={fields} />}
 *     chart={<SpansHistogram />}
 *     fallback={list.error && <SpansExplorer.ListError error={list.error} />}
 *   >
 *     {list.isLoading ? (
 *       <SpansExplorer.ListSkeleton />
 *     ) : (
 *       <SpansExplorer.List>
 *         <SpansExplorer.ListHeader />
 *         <SpansExplorer.ListEmpty />
 *         <SpansExplorer.ListRows />
 *         {footer}
 *       </SpansExplorer.List>
 *     )}
 *   </SpansExplorer.Body>
 * </SpansExplorer>
 *
 * // The chart calls its own data hook and picks its state.
 * function SpansHistogram() {
 *   const { data, isLoading, isUpdating, error } = useSpansHistogram(useSpansHistogramRequest({ timeRange, where }));
 *   if (isLoading) return <SpansExplorer.HistogramSkeleton />;
 *   if (error) return <SpansExplorer.HistogramError />;
 *   if (isUpdating) return <SpansExplorer.HistogramUpdating><SpansExplorer.Histogram data={data} /></SpansExplorer.HistogramUpdating>;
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
  HistogramUpdating: ObservabilityHistogramUpdating,
  List: SpansExplorerList,
  ListHeader: SpansExplorerListHeader,
  ListEmpty: SpansExplorerListEmpty,
  ListRows: SpansExplorerListRows,
  ListSkeleton: SpansExplorerListSkeleton,
  ListError: SpansExplorerListError,
  LoadMore: SpansExplorerLoadMore,
  LoadMoreError: SpansExplorerLoadMoreError,
  LoadingMore: SpansExplorerLoadingMore,
});

export { useSpansExplorer } from './spans-explorer-context';
export type { SpansExplorerContextValue } from './spans-explorer-context';
export type { SpansExplorerRootProps } from './spans-explorer-root';
export type {
  SpansExplorerBodyProps,
  SpansExplorerFilterBarProps,
  SpansExplorerHistogramProps,
  SpansExplorerListErrorProps,
} from './spans-explorer-parts';
export type { SpansExplorerListProps } from './spans-explorer-list';
export type { SpansExplorerListRowsProps } from './spans-explorer-list-rows';
