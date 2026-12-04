import type { SpansHistogram } from '@mastra/react/hooks/traces';
import type { ReactNode } from 'react';
import { ColumnsMenu } from '../../../traces/components/columns-menu';
import type { ColumnsMenuSupport } from '../../../traces/components/columns-menu';
import { NoTracesInfo } from '../../../traces/components/no-traces-info';
import { TracesErrorContent } from '../../../traces/components/traces-error-content';
import { spanListColumns } from '../../../traces/components/traces-list/trace-list-column-sets';
import { TracesListLoadMore } from '../../../traces/components/traces-list/traces-list-load-more';
import type { TracesListLoadMoreProps } from '../../../traces/components/traces-list/traces-list-load-more';
import { TracesListLoadingMore } from '../../../traces/components/traces-list/traces-list-loading-more';
import { TracesListSkeleton } from '../../../traces/components/traces-list/traces-list-skeleton';
import { SpansFilterBar } from '../spans-filter-bar';
import type { SpansFilterBarProps } from '../spans-filter-bar';
import { useSpansExplorer } from './spans-explorer-context';
import { SpansExplorerListHeader } from './spans-explorer-list-header';
import { SPANS_LIST_ID } from './spans-explorer-list-id';
import {
  ObservabilityHistogram,
  ObservabilityHistogramError,
  ObservabilityHistogramSkeleton,
} from '@/domains/observability/components/observability-histogram';
import { ObservabilityListBody } from '@/domains/observability/components/observability-list-body';
import { bucketCountRows, zoomWindow } from '@/domains/observability/lib/histogram-buckets';

const HISTOGRAM_LABEL = 'Spans over time';

export type SpansExplorerBodyProps = {
  /** Controls above the list (saved views, filters, columns…). */
  toolbar?: ReactNode;
  /** Full-width chart between the toolbar and the list, e.g. `<SpansExplorer.Histogram />`. */
  chart?: ReactNode;
  /** Stands in for the list (and hides the chart), e.g. `<SpansExplorer.ListError />` when the list failed. */
  fallback?: ReactNode;
  /** The list's place: `SpansExplorer.ListSkeleton` while the host loads the first page, then `SpansExplorer.List`. */
  children: ReactNode;
};

/** The spans page body. Once the host has spans and none match, it shows the empty state in the list's place. */
export function SpansExplorerBody({ toolbar, chart, fallback, children }: SpansExplorerBodyProps) {
  const { rows, filters, selection } = useSpansExplorer();
  // Same rule as /traces: an empty window without filters gets the full-page empty state.
  const isEmpty = rows?.length === 0 && !filters.contentFiltersApplied && !selection;
  const empty = isEmpty ? (
    <NoTracesInfo
      resource="spans"
      datePreset={filters.datePreset}
      dateFrom={filters.dateFrom}
      dateTo={filters.dateTo}
    />
  ) : undefined;

  return (
    <>
      <h1 className="sr-only">Spans</h1>
      <ObservabilityListBody toolbar={toolbar} chart={chart} fallback={fallback || empty}>
        {children}
      </ObservabilityListBody>
    </>
  );
}

export type SpansExplorerFilterBarProps = Pick<
  SpansFilterBarProps,
  'fields' | 'minDate' | 'describeSuggestionsError' | 'timeRangeDisabled'
>;

/** The spans filter bar over the explorer's filters: the time range plus the fields the host offers. */
export function SpansExplorerFilterBar(props: SpansExplorerFilterBarProps) {
  const { filters } = useSpansExplorer();
  return (
    <SpansFilterBar
      {...props}
      datePreset={filters.datePreset}
      dateFrom={filters.dateFrom}
      dateTo={filters.dateTo}
      tokens={filters.tokens}
      groups={filters.groups}
      onDatePresetChange={filters.onDatePresetChange}
      onDateChange={filters.onDateChange}
      onDateRangeChange={filters.onDateRangeChange}
      onDateReset={filters.onDateReset}
      onFiltersChange={filters.onFiltersChange}
    />
  );
}

/** The "Columns" picker of the spans list, over the explorer's columns. */
export function SpansExplorerColumnsMenu({ support }: { support: ColumnsMenuSupport }) {
  const { columns, onColumnsChange } = useSpansExplorer();
  return <ColumnsMenu scope="spans" value={columns} onChange={onColumnsChange} support={support} />;
}

export type SpansExplorerHistogramProps = {
  /** Span and error counts over the window (`useSpansHistogram(…).data` from `@mastra/react/hooks/traces`). */
  data: NonNullable<SpansHistogram['data']>;
};

/** Span and error counts over the list's window. Dragging across bars narrows the list to their time span. */
export function SpansExplorerHistogram({ data }: SpansExplorerHistogramProps) {
  const { filters } = useSpansExplorer();
  const buckets = bucketCountRows(data.rows, data.timeRange);
  return (
    <ObservabilityHistogram
      label={HISTOGRAM_LABEL}
      resourceLabel="Spans"
      buckets={buckets}
      onZoom={range => {
        const { from, to } = zoomWindow(buckets, range, data.timeRange);
        filters.onZoom(from, to);
      }}
    />
  );
}

/** The histogram strip while the host loads the counts. */
export function SpansExplorerHistogramSkeleton() {
  return <ObservabilityHistogramSkeleton label={HISTOGRAM_LABEL} />;
}

/** The histogram strip when the counts failed to load. */
export function SpansExplorerHistogramError() {
  return <ObservabilityHistogramError label={HISTOGRAM_LABEL} />;
}

/** The list's place while the host loads the first page: the same columns, skeleton rows. */
export function SpansExplorerListSkeleton() {
  const { displayedColumns } = useSpansExplorer();
  return (
    <TracesListSkeleton
      listId={SPANS_LIST_ID}
      columns={spanListColumns(displayedColumns)}
      label="Loading spans"
      header={<SpansExplorerListHeader />}
    />
  );
}

export interface SpansExplorerListErrorProps {
  /** The error the host's list request failed with. */
  error: unknown;
  /** Shown when the session expired (a 401), with the host's way to log in again, e.g. `SessionExpired`. */
  sessionExpired?: ReactNode;
}

/** The list failed to load: pass it as `SpansExplorer.Body`'s `fallback`. */
export function SpansExplorerListError({ error, sessionExpired }: SpansExplorerListErrorProps) {
  return (
    <TracesErrorContent
      error={error}
      resource="spans"
      errorTitle="Failed to load spans"
      sessionExpired={sessionExpired}
    />
  );
}

/** The end of the list while the host has another page: asks for it once scrolled into view. */
export function SpansExplorerLoadMore(props: TracesListLoadMoreProps) {
  return <TracesListLoadMore {...props} />;
}

/** Under the rows while the host loads the next page. */
export function SpansExplorerLoadingMore() {
  return <TracesListLoadingMore label="Loading more spans" />;
}
