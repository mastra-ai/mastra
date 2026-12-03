import { useMastraClient } from '@mastra/react';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import { createTraceQueryValuesResolver, useEntityNames, useEnvironments } from '@mastra/react/hooks/traces';
import type { TraceQueryDiscoveryTimeRange } from '@mastra/react/hooks/traces';
import { useMemo } from 'react';
import { createSpanFilterBarFields } from '../span-filters';
import { withTokenSearchFields } from '@/domains/observability/lib/token-search-predicate';
import type { FilterBarField } from '@/ds/components/FilterBar';
import { FILTER_BAR_TIME_RANGE_FIELD } from '@/ds/components/FilterBar/filter-bar-time-range';

const NO_SUGGESTIONS: string[] = [];

export type UseSpansFilterBarFieldsOptions = {
  /** Window the value suggestions are looked up in. */
  timeRange: TraceQueryDiscoveryTimeRange;
  withTokenSearch?: boolean;
};

/**
 * The fields the spans filter bar offers, through the Mastra client: the time range plus the fields
 * `querySpans()` accepts, with the entity names and environments it suggests and a resolver of the values
 * observed in the window. Context, model and outcome fields and streaming timings are only included when
 * the store declares them. Pass the result as `SpansExplorer.FilterBar`'s `fields`.
 */
export function useSpansFilterBarFields({
  timeRange,
  withTokenSearch = false,
}: UseSpansFilterBarFieldsOptions): FilterBarField[] {
  const client = useMastraClient();
  const { data: capabilities } = useObservabilityCapabilities();
  const withContextFields = capabilities?.capabilities.spanQueryContextFields ?? false;
  const withTimeToFirstChunk = capabilities?.capabilities.traceQueryTimeToFirstChunk ?? false;
  const withTimeToFirstToken = capabilities?.capabilities.traceQueryTimeToFirstToken ?? false;
  const withOutcomeFields = capabilities?.capabilities.spanQueryOutcomeFields ?? false;
  const withModelFields = capabilities?.capabilities.spanQueryModelFields ?? false;
  const { data: entityNames = NO_SUGGESTIONS } = useEntityNames();
  const { data: environments = NO_SUGGESTIONS } = useEnvironments();

  // Memoized for correctness: static suggestion lists become the value editor's Combobox
  // `items`, which loops if handed a new array on every render.
  return useMemo(
    () => [
      FILTER_BAR_TIME_RANGE_FIELD,
      ...withTokenSearchFields(
        createSpanFilterBarFields({
          withContextFields,
          withTimeToFirstChunk,
          withTimeToFirstToken,
          withOutcomeFields,
          withModelFields,
          entityNames,
          environments,
          valueSuggestions: path => createTraceQueryValuesResolver(client, timeRange, 'spans', path),
        }),
        withTokenSearch,
      ),
    ],
    [
      withTokenSearch,
      withContextFields,
      withTimeToFirstChunk,
      withTimeToFirstToken,
      withOutcomeFields,
      withModelFields,
      entityNames,
      environments,
      client,
      timeRange,
    ],
  );
}
