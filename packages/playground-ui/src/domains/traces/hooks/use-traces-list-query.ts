import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import type { TracesFilters, TracesSort } from '../components/traces-explorer/traces-explorer-actions';
import {
  buildTracesListLegacyFilters,
  buildTracesListQuery,
  resolveTracesSort,
  resolveTracesSupport,
  sanitizeTracesFiltersFor,
} from '../components/traces-explorer/traces-explorer-support';
import type { TracesExplorerFeatures, TracesRootSource } from '../components/traces-explorer/traces-explorer-support';
import { useTracesDateWindow } from '../components/traces-explorer/use-traces-date-window';
import type { TracesListViewTrace } from '../components/traces-list/traces-list-types';
import type { TraceColumnPreferences } from '../trace-list-columns';
import { useTracesListSource } from './use-traces-list-source';
import { hasTokenSearchFilter } from '@/domains/observability/lib/token-search-predicate';

export type UseTracesListQueryArgs = {
  /** The host's filters, as it hands them to `TracesExplorer`. */
  filters: TracesFilters;
  sort: TracesSort;
  /** The visible columns: a TTFC/TTFT sort only runs on a shown column. */
  columns: TraceColumnPreferences;
  /** The store's capabilities; `undefined` while they load, so nothing is asked yet. */
  capabilities?: GetObservabilityCapabilitiesResponse;
  features?: TracesExplorerFeatures;
  rootSource?: TracesRootSource;
};

/** The traces list, as the host renders it: the rows (or their skeleton), its error, and how to page it. */
export type TracesListQuery = {
  /** Every page loaded so far; `undefined` until the first one arrives. Pass it as `TracesExplorer`'s `rows`. */
  rows?: TracesListViewTrace[];
  /** The first page is loading: render `TracesExplorer.ListSkeleton` in the list's place. */
  isLoading: boolean;
  /**
   * The list failed: render `TracesExplorer.ListError` (or a retry of your own) as `TracesExplorer.Body`'s
   * `fallback`, unless only the next page failed (`isFetchNextPageError`).
   */
  error?: Error;
  /** The next page failed; the rows loaded before it stay. Render `TracesExplorer.LoadMoreError` under them. */
  isFetchNextPageError: boolean;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  /** A request is in flight, background refreshes included. */
  isFetching: boolean;
  fetchNextPage: () => void;
  refetch: () => void;
};

/**
 * Studio's traces list for the explorer, through the Mastra client: the trace query for the filters and
 * sort (or `listTracesLight` on servers without it), polled for new traces.
 */
export function useTracesListQuery({
  filters: rawFilters,
  sort: hostSort,
  columns,
  capabilities,
  features,
  rootSource,
}: UseTracesListQueryArgs): TracesListQuery {
  const support = resolveTracesSupport(capabilities, features);
  const filters = sanitizeTracesFiltersFor(rawFilters, support);
  const { dateFrom, dateTo } = useTracesDateWindow(rawFilters);
  const sort = resolveTracesSort(hostSort, support, columns);
  const hasTokenSearch = support.withTokenSearch && [...filters.tokens, ...filters.groups].some(hasTokenSearchFilter);

  const list = useTracesListSource({
    rolling: !dateTo,
    query: now => buildTracesListQuery({ filters, dateFrom, dateTo, support, rootSource, now }),
    orderBy: [sort],
    // An explicit projection must never fall back to the legacy list endpoint.
    withQueryTrace: rootSource === 'aggregated' || support.withQueryTrace,
    withDeltaPolling: !hasTokenSearch && rootSource !== 'aggregated' && support.withDeltaPolling,
    enabled: !!capabilities,
    legacyFilters: buildTracesListLegacyFilters({ filters, dateFrom, dateTo }),
  });

  return {
    rows: list.isLoading ? undefined : list.rows,
    isLoading: list.isLoading,
    error: list.error ?? undefined,
    isFetchNextPageError: list.isFetchNextPageError,
    hasNextPage: list.hasNextPage,
    isFetchingNextPage: list.isFetchingNextPage,
    isFetching: list.isFetching,
    fetchNextPage: list.fetchNextPage,
    refetch: list.refetch,
  };
}
