import { useMemo, useState } from 'react';
import { useObservabilityCapabilities } from '../capabilities/use-observability-capabilities';
import { useSpanQueryAvailable } from '../capabilities/use-span-query-available';
import { useThreadQueryAvailable } from '../capabilities/use-thread-query-available';
import { useTraceQueryAvailable } from '../capabilities/use-trace-query-available';
import { useTraceQueryDiscoveryAvailable } from '../capabilities/use-trace-query-discovery-available';
import { useTraceMetadataFilterFields } from './use-trace-metadata-filter-fields';
import type { TraceQueryDiscoveryTimeRange } from './use-trace-metadata-filter-fields';

/** A trace-style list whose columns can be picked. */
export type TraceColumnsScope = 'traces' | 'spans' | 'threads';

const NO_KEYS: readonly string[] = [];
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** The last seven days, ending now. */
const lastWeek = (): TraceQueryDiscoveryTimeRange => {
  const now = Date.now();
  return { from: new Date(now - WEEK_MS).toISOString(), to: new Date(now).toISOString() };
};

export type UseTraceColumnsSupportArgs = {
  /** Which list the columns belong to; each scope checks its own query capability. */
  scope: TraceColumnsScope;
  /** Window metadata keys are discovered in. Pass the list's range to share the filter bar's cached discovery. Defaults to the last seven days. */
  discoveryTimeRange?: TraceQueryDiscoveryTimeRange;
  /** Host-level switch for the query API. When false, metadata columns can't be added. Defaults to true. */
  queryEnabled?: boolean;
};

/** What a list's columns picker can offer (`ColumnsMenu`'s `support` in `@mastra/playground-ui`). */
export type TraceColumnsSupport = {
  /** The scope's query API is on, so metadata columns can be added. */
  withQuery: boolean;
  /** The store records each root's time to first chunk, so its column is offered. */
  withTimeToFirstChunk: boolean;
  /** The store records each root's time to first token, so its column is offered. */
  withTimeToFirstToken: boolean;
  /** Top-level metadata keys observed in the window (traces only), offered as metadata columns. */
  metadataKeys: readonly string[];
};

/** The capability check of the list's scope. */
function useScopeQueryAvailable(scope: TraceColumnsScope) {
  const traceQuery = useTraceQueryAvailable();
  const spanQuery = useSpanQueryAvailable();
  const threadQuery = useThreadQueryAvailable();
  if (scope === 'spans') return spanQuery;
  if (scope === 'threads') return threadQuery;
  return traceQuery;
}

/** Metadata columns read top-level keys only, so nested paths collapse to their first segment. */
function topLevelKeys(fields: readonly { path: string }[]): string[] {
  const keys = new Set<string>();
  for (const field of fields) {
    const key = field.path.replace(/^metadata\./, '').split('.')[0];
    if (key) keys.add(key);
  }
  return [...keys].sort();
}

/**
 * What the columns picker of a trace-style list can offer, through the Mastra client: the scope's query
 * capability, the streaming timings the store records, and (for traces) the metadata keys observed in the
 * window. Render the picker's skeleton while `isLoading`, then the picker with `support={data}`.
 */
export function useTraceColumnsSupport({
  scope,
  discoveryTimeRange,
  queryEnabled = true,
}: UseTraceColumnsSupportArgs): {
  data: TraceColumnsSupport;
  isLoading: boolean;
} {
  const queryAvailable = useScopeQueryAvailable(scope);
  const discoveryAvailable = useTraceQueryDiscoveryAvailable();
  const { data: capabilities, isLoading: isCapabilitiesLoading } = useObservabilityCapabilities();
  const [defaultTimeRange] = useState(lastWeek);

  const withQuery = queryAvailable.enabled && queryEnabled;
  const { fields } = useTraceMetadataFilterFields({
    timeRange: discoveryTimeRange ?? defaultTimeRange,
    queryOptions: { enabled: scope === 'traces' && withQuery && discoveryAvailable.enabled },
  });
  // Memoized for correctness: the keys become the metadata Combobox's items, which loop on a new array every render.
  const metadataKeys = useMemo(() => (fields.length > 0 ? topLevelKeys(fields) : NO_KEYS), [fields]);

  return {
    data: {
      withQuery,
      withTimeToFirstChunk: withQuery && (capabilities?.capabilities.traceQueryTimeToFirstChunk ?? false),
      withTimeToFirstToken: withQuery && (capabilities?.capabilities.traceQueryTimeToFirstToken ?? false),
      metadataKeys,
    },
    isLoading: queryAvailable.isLoading || isCapabilitiesLoading,
  };
}
