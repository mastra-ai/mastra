import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { useTraceMetadataFilterFields } from '@mastra/react/hooks/traces';
import type { TracesFilters } from '../components/traces-explorer/traces-explorer-actions';
import { NO_TRACES_DISCOVERY } from '../components/traces-explorer/traces-explorer-data';
import type { TracesExplorerDiscovery } from '../components/traces-explorer/traces-explorer-data';
import { resolveTracesSupport } from '../components/traces-explorer/traces-explorer-support';
import type { TracesExplorerFeatures } from '../components/traces-explorer/traces-explorer-support';
import { useTracesDiscoveryWindow } from './use-traces-discovery-window';

export type UseTracesDiscoveryQueryArgs = {
  filters: TracesFilters;
  /** The store's capabilities; `undefined` while they load, so nothing is asked yet. */
  capabilities?: GetObservabilityCapabilitiesResponse;
  features?: TracesExplorerFeatures;
};

/**
 * Studio's field discovery for the explorer, through the Mastra client: the metadata fields observed on
 * traces in the filters' window, once the server supports discovery. `undefined` while they first load:
 * render `TracesExplorer.Skeleton` until then, so the filter bar never shows half its fields; then pass
 * the result as `TracesExplorer`'s `discovery`.
 */
export function useTracesDiscoveryQuery({
  filters,
  capabilities,
  features,
}: UseTracesDiscoveryQueryArgs): TracesExplorerDiscovery | undefined {
  const { withDiscovery } = resolveTracesSupport(capabilities, features);
  const timeRange = useTracesDiscoveryWindow(filters);
  const { fields, canonicalFields, isLoading } = useTraceMetadataFilterFields({
    timeRange,
    queryOptions: { enabled: withDiscovery },
  });
  if (!capabilities || isLoading) return undefined;
  if (!withDiscovery) return NO_TRACES_DISCOVERY;
  return { fields, canonicalFields };
}
