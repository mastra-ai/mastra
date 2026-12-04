import { TracesExplorerBody } from './traces-explorer-body';
import { TracesExplorerColumnsMenu } from './traces-explorer-columns-menu';
import {
  TracesExplorerFilterBar,
  TracesExplorerFilterChips,
  TracesExplorerTimeRangeChip,
} from './traces-explorer-filter-bar';
import { TracesExplorerHistogram } from './traces-explorer-histogram';
import { TracesExplorerLayout } from './traces-explorer-layout';
import { TracesExplorerList } from './traces-explorer-list';
import { TracesExplorerListEmpty } from './traces-explorer-list-empty';
import { TracesExplorerListHeader } from './traces-explorer-list-header';
import { TracesExplorerListRows } from './traces-explorer-list-rows';
import {
  TracesExplorerDatasetButton,
  TracesExplorerOpenFullThreadButton,
  TracesExplorerPanel,
  TracesExplorerPanelFrame,
  TracesExplorerPanelNavigation,
  TracesExplorerScoreDrawer,
} from './traces-explorer-panel';
import { TracesExplorerRoot } from './traces-explorer-root';
import { TracesExplorerSavedViews } from './traces-explorer-saved-views';
import { TracesExplorerSpans } from './traces-explorer-spans';
import {
  TracesExplorerHistogramError,
  TracesExplorerHistogramSkeleton,
  TracesExplorerListError,
  TracesExplorerListSkeleton,
  TracesExplorerLoadMore,
  TracesExplorerLoadMoreError,
  TracesExplorerLoadingMore,
  TracesExplorerSkeleton,
} from './traces-explorer-states';
import { ObservabilityHistogramUpdating } from '@/domains/observability/components/observability-histogram';

/**
 * The traces page as a compound component that never fetches: the root takes the host's state, what
 * the store supports and the listed rows; each part takes its own records; every action goes back to
 * the host through a callback. No part takes a loading or error flag: while the host loads a part's
 * records it renders that part's skeleton (`TracesExplorer.Skeleton`, `ListSkeleton`, `HistogramSkeleton`,
 * `LoadingMore`), and its error part when they failed (`ListError`, `LoadMoreError`, `HistogramError`). Studio loads the
 * records with the `use-traces-*-query` hooks; any other host (e.g. an MCP server app) builds the same
 * records from its own transport.
 */
export const TracesExplorer = Object.assign(TracesExplorerRoot, {
  Layout: TracesExplorerLayout,
  Body: TracesExplorerBody,
  Skeleton: TracesExplorerSkeleton,
  FilterBar: TracesExplorerFilterBar,
  FilterChips: TracesExplorerFilterChips,
  TimeRangeChip: TracesExplorerTimeRangeChip,
  ColumnsMenu: TracesExplorerColumnsMenu,
  Histogram: TracesExplorerHistogram,
  HistogramSkeleton: TracesExplorerHistogramSkeleton,
  HistogramError: TracesExplorerHistogramError,
  HistogramUpdating: ObservabilityHistogramUpdating,
  List: TracesExplorerList,
  ListHeader: TracesExplorerListHeader,
  ListEmpty: TracesExplorerListEmpty,
  ListRows: TracesExplorerListRows,
  ListSkeleton: TracesExplorerListSkeleton,
  ListError: TracesExplorerListError,
  LoadMore: TracesExplorerLoadMore,
  LoadMoreError: TracesExplorerLoadMoreError,
  LoadingMore: TracesExplorerLoadingMore,
  Panel: TracesExplorerPanel,
  PanelFrame: TracesExplorerPanelFrame,
  PanelNavigation: TracesExplorerPanelNavigation,
  Spans: TracesExplorerSpans,
  OpenFullThreadButton: TracesExplorerOpenFullThreadButton,
  DatasetButton: TracesExplorerDatasetButton,
  ScoreDrawer: TracesExplorerScoreDrawer,
  SavedViews: TracesExplorerSavedViews,
});

export type { TracesExplorerRootProps } from './traces-explorer-root';
export type { TracesExplorerLayoutProps } from './traces-explorer-layout';
export type { TracesExplorerListErrorProps } from './traces-explorer-states';
export type { TracesExplorerBodyProps } from './traces-explorer-body';
export type {
  TracesExplorerFilterBarProps,
  TracesExplorerFilterChipsProps,
  TracesExplorerTimeRangeChipProps,
} from './traces-explorer-filter-bar';
export type { TracesExplorerHistogramProps } from './traces-explorer-histogram';
export type { TracesExplorerListProps } from './traces-explorer-list';
export type { TracesExplorerListRowsProps } from './traces-explorer-list-rows';
export { useTracesExplorerPanel } from './traces-explorer-panel-context';
export type {
  TracesExplorerPanelContextValue,
  TracesExplorerPanelDatasetDialog,
  TracesExplorerPanelThread,
} from './traces-explorer-panel-context';
export type {
  TracesExplorerPanelFrameProps,
  TracesExplorerPanelProps,
  TracesExplorerScoreDrawerProps,
} from './traces-explorer-panel';
export type { TracesExplorerSavedViewsProps } from './traces-explorer-saved-views';
export type { TracesExplorerSpansProps } from './traces-explorer-spans';
export {
  DEFAULT_TRACES_FILTERS,
  DEFAULT_TRACES_SORT,
  EMPTY_TRACES_SELECTION,
  TRACES_SORT_FIELDS,
  resolveTracesDateWindow,
} from './traces-explorer-actions';
export type {
  TracesExplorerState,
  TracesFilters,
  TracesSelection,
  TracesSort,
  TracesSortDirection,
  TracesSortField,
} from './traces-explorer-actions';
export {
  useTraceUsageColumns,
  useTracesColumns,
  useTracesConfig,
  useTracesFilters,
  useTracesList,
  useTracesSelection,
} from './traces-explorer-context';
export { NO_TRACES_DISCOVERY } from './traces-explorer-data';
export type {
  TracesExplorerDiscovery,
  TracesExplorerFilterSuggestions,
  TracesExplorerHistogram,
  TracesExplorerUsage,
} from './traces-explorer-data';
export {
  buildTracesHistogramRequest,
  buildTracesListLegacyFilters,
  buildTracesListQuery,
  canShowTracesHistogram,
  resolveTraceUsageColumns,
  resolveTracesSort,
  resolveTracesSupport,
  sanitizeTracesFiltersFor,
} from './traces-explorer-support';
export type {
  TraceUsageColumns,
  TracesExplorerFeatures,
  TracesExplorerScope,
  TracesMetricsSupport,
  TracesRootSource,
  TracesSupport,
} from './traces-explorer-support';
export { useTracesDateWindow } from './use-traces-date-window';
export { useTracesFilterBar, useTracesFilterBarFields } from './use-traces-filter-bar';

export type { FeedbackOptions } from '../feedback-options';
