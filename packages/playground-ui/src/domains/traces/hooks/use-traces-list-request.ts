import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import type { UseTracesListSourceArgs } from '@mastra/react/hooks/traces';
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
import type { TraceColumnPreferences } from '../trace-list-columns';
import { hasTokenSearchFilter } from '@/domains/observability/lib/token-search-predicate';

export type UseTracesListRequestArgs = {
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

/**
 * What the explorer's traces list asks for: the trace query for the filters and sort (or the legacy list on
 * servers without it), and how it polls for new traces. The host loads it with `useTracesListSource` from
 * `@mastra/react/hooks/traces` and hands the result's `data` to `TracesExplorer` as `traces`.
 */
export function useTracesListRequest({
  filters: rawFilters,
  sort: hostSort,
  columns,
  capabilities,
  features,
  rootSource,
}: UseTracesListRequestArgs): UseTracesListSourceArgs {
  const support = resolveTracesSupport(capabilities, features);
  const filters = sanitizeTracesFiltersFor(rawFilters, support);
  const { dateFrom, dateTo } = useTracesDateWindow(rawFilters);
  const sort = resolveTracesSort(hostSort, support, columns);
  const hasTokenSearch = support.withTokenSearch && [...filters.tokens, ...filters.groups].some(hasTokenSearchFilter);

  return {
    rolling: !dateTo,
    query: now => buildTracesListQuery({ filters, dateFrom, dateTo, support, rootSource, now }),
    orderBy: [sort],
    // An explicit projection must never fall back to the legacy list endpoint.
    withQueryTrace: rootSource === 'aggregated' || support.withQueryTrace,
    withDeltaPolling: !hasTokenSearch && rootSource !== 'aggregated' && support.withDeltaPolling,
    enabled: !!capabilities,
    legacyFilters: buildTracesListLegacyFilters({ filters, dateFrom, dateTo }),
  };
}
