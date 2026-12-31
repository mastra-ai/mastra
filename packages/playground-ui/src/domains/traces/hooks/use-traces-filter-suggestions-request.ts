import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import type { UseTraceFilterSuggestionsArgs } from '@mastra/react/hooks/traces';
import { getSelectedEntityOption } from '../components/traces-explorer/traces-explorer-actions';
import type { TracesFilters } from '../components/traces-explorer/traces-explorer-actions';
import { resolveTracesSupport, sanitizeTracesFiltersFor } from '../components/traces-explorer/traces-explorer-support';
import type { TracesExplorerFeatures } from '../components/traces-explorer/traces-explorer-support';
import { useTracesDiscoveryWindow } from './use-traces-discovery-window';

export type UseTracesFilterSuggestionsRequestArgs = {
  filters: TracesFilters;
  /** The store's capabilities; `undefined` while they load. */
  capabilities?: GetObservabilityCapabilitiesResponse;
  features?: TracesExplorerFeatures;
};

/**
 * What the filter bar's suggestions are looked up for: the names of the selected root entity type, and the
 * values observed in the filters' window once the server runs trace queries. The host loads them with
 * `useTraceFilterSuggestions` from `@mastra/react/hooks/traces` and hands the result to
 * `TracesExplorer.FilterBar` as `suggestions`.
 */
export function useTracesFilterSuggestionsRequest({
  filters: rawFilters,
  capabilities,
  features,
}: UseTracesFilterSuggestionsRequestArgs): UseTraceFilterSuggestionsArgs {
  const support = resolveTracesSupport(capabilities, features);
  const filters = sanitizeTracesFiltersFor(rawFilters, support);
  const timeRange = useTracesDiscoveryWindow(rawFilters);
  return {
    entityType: getSelectedEntityOption(filters.tokens)?.entityType,
    timeRange,
    withValues: support.withQueryTrace,
  };
}
