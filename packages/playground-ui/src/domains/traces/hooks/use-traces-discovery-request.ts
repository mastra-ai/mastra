import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import type { TraceQueryDiscoveryTimeRange } from '@mastra/react/hooks/traces';
import type { TracesFilters } from '../components/traces-explorer/traces-explorer-actions';
import { resolveTracesSupport } from '../components/traces-explorer/traces-explorer-support';
import type { TracesExplorerFeatures } from '../components/traces-explorer/traces-explorer-support';
import { useTracesDiscoveryWindow } from './use-traces-discovery-window';

export type UseTracesDiscoveryRequestArgs = {
  filters: TracesFilters;
  /** The store's capabilities; `undefined` while they load, so nothing is asked yet. */
  capabilities?: GetObservabilityCapabilitiesResponse;
  features?: TracesExplorerFeatures;
};

/** The arguments of `useTraceMetadataFilterFields` (`@mastra/react/hooks/traces`). */
export type TracesDiscoveryRequest = {
  timeRange: TraceQueryDiscoveryTimeRange;
  queryOptions: { enabled: boolean };
};

/**
 * Where the explorer discovers metadata fields: the filters' window, once the server supports discovery. The
 * host loads them with `useTraceMetadataFilterFields` from `@mastra/react/hooks/traces`, renders
 * `TracesExplorer.Skeleton` while they first load (so the filter bar never shows half its fields), then hands
 * the result to `TracesExplorer` as `discovery`.
 */
export function useTracesDiscoveryRequest({
  filters,
  capabilities,
  features,
}: UseTracesDiscoveryRequestArgs): TracesDiscoveryRequest {
  const { withDiscovery } = resolveTracesSupport(capabilities, features);
  const timeRange = useTracesDiscoveryWindow(filters);
  return { timeRange, queryOptions: { enabled: withDiscovery } };
}
