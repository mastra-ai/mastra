import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import type { SpanFilterSuggestions } from '@mastra/react/hooks/traces';
import { useMemo } from 'react';
import { createSpanFilterBarFields } from '../span-filters';
import { withTokenSearchFields } from '@/domains/observability/lib/token-search-predicate';
import type { FilterBarField } from '@/ds/components/FilterBar';
import { FILTER_BAR_TIME_RANGE_FIELD } from '@/ds/components/FilterBar/filter-bar-time-range';

export type UseSpansFilterBarFieldsOptions = {
  /** The store's capabilities (`useObservabilityCapabilities`); `undefined` while they load. */
  capabilities?: GetObservabilityCapabilitiesResponse;
  /** What the fields suggest (`useSpanFilterSuggestions` from `@mastra/react/hooks/traces`). */
  suggestions: SpanFilterSuggestions;
  withTokenSearch?: boolean;
};

/**
 * The fields the spans filter bar offers: the time range plus the fields `querySpans()` accepts, with the
 * host's suggestions. Context, model and outcome fields and streaming timings are only included when the store
 * declares them. Pass the result as `SpansExplorer.FilterBar`'s `fields`.
 */
export function useSpansFilterBarFields({
  capabilities,
  suggestions,
  withTokenSearch = false,
}: UseSpansFilterBarFieldsOptions): FilterBarField[] {
  const withContextFields = capabilities?.capabilities.spanQueryContextFields ?? false;
  const withTimeToFirstChunk = capabilities?.capabilities.traceQueryTimeToFirstChunk ?? false;
  const withTimeToFirstToken = capabilities?.capabilities.traceQueryTimeToFirstToken ?? false;
  const withOutcomeFields = capabilities?.capabilities.spanQueryOutcomeFields ?? false;
  const withModelFields = capabilities?.capabilities.spanQueryModelFields ?? false;
  const { entityNames, environments, resolveValues } = suggestions;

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
          valueSuggestions: resolveValues,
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
      resolveValues,
    ],
  );
}
