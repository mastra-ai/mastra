import { useTraceMetadataFilterFields } from '@mastra/react/hooks/traces';
import type { TraceQueryDiscoveryTimeRange } from '@mastra/react/hooks/traces';
import { useMemo, useState } from 'react';
import type { ColumnsMenuSupport } from '../components/columns-menu/columns-menu';
import { UNSUPPORTED_USAGE_REASON } from '../components/traces-explorer/traces-explorer-support';
import type { TracesMetricsSupport } from '../components/traces-explorer/traces-explorer-support';
import type { TraceColumnScope } from '../trace-list-columns';
import { resolveTraceQueryTimeRange } from '../trace-query-filters';
import {
  useObservabilityCapabilities,
  useSpanQueryAvailable,
  useThreadQueryAvailable,
  useTraceQueryAvailable,
  useTraceQueryDiscoveryAvailable,
} from '@/domains/capabilities';

const NO_KEYS: readonly string[] = [];
const UNSUPPORTED_METRICS: TracesMetricsSupport = { supported: false };

export type UseColumnsMenuSupportArgs = {
  /** Which list the columns belong to; each scope checks its own query capability. */
  scope: TraceColumnScope;
  /** Window metadata keys are discovered in. Pass the list's range to share the filter bar's cached discovery. Defaults to the last seven days. */
  discoveryTimeRange?: TraceQueryDiscoveryTimeRange;
  /** Whether the store reports token and cost metrics (traces only). Usage columns are unavailable when omitted. */
  metricsSupport?: TracesMetricsSupport;
  /** Host-level switch for the query API. When false, metadata columns can't be added. Defaults to true. */
  queryEnabled?: boolean;
};

/** The capability check of the list's scope. */
function useScopeQueryAvailable(scope: TraceColumnScope) {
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

/** The columns picker's support as the host renders it: `ColumnsMenuSkeleton` while `isLoading`. */
export type ColumnsMenuSupportQuery = {
  data: ColumnsMenuSupport;
  isLoading: boolean;
};

/**
 * What the "Columns" picker of a trace-style list can offer, through the Mastra client: the scope's query
 * capability, the streaming timings the store records, and (for traces) the metadata keys observed in the
 * window. In the component that calls it: `ColumnsMenuSkeleton` while `isLoading`, then `ColumnsMenu`
 * with `support={data}`.
 */
export function useColumnsMenuSupport({
  scope,
  discoveryTimeRange,
  metricsSupport = UNSUPPORTED_METRICS,
  queryEnabled = true,
}: UseColumnsMenuSupportArgs): ColumnsMenuSupportQuery {
  const queryAvailable = useScopeQueryAvailable(scope);
  const discoveryAvailable = useTraceQueryDiscoveryAvailable();
  const { data: capabilities, isLoading: isCapabilitiesLoading } = useObservabilityCapabilities();
  const [defaultTimeRange] = useState(() => resolveTraceQueryTimeRange(undefined, undefined, new Date()));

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
      usageDisabledReason: metricsSupport.supported ? undefined : UNSUPPORTED_USAGE_REASON,
    },
    isLoading: queryAvailable.isLoading || isCapabilitiesLoading,
  };
}
