import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import type { ThreadFilterSuggestions } from '@mastra/react/hooks/traces';
import { useMemo } from 'react';
import { createThreadFilterBarFields } from '../thread-filters';
import { resolveThreadsSupport } from './use-threads-list-request';
import type { FilterBarField } from '@/ds/components/FilterBar';
import { FILTER_BAR_TIME_RANGE_FIELD } from '@/ds/components/FilterBar/filter-bar-time-range';

export type UseThreadsFilterBarFieldsOptions = {
  /** The store's capabilities (`useObservabilityCapabilities`); `undefined` while they load. */
  capabilities?: GetObservabilityCapabilitiesResponse;
  /** What the fields suggest (`useThreadFilterSuggestions` from `@mastra/react/hooks/traces`). */
  suggestions: ThreadFilterSuggestions;
};

/**
 * The fields the threads filter bar offers: the time range plus the fields `queryTraceThreads()` accepts, with
 * the host's suggestions. Streaming timings are only included when the store records them. Pass the result as
 * `ThreadsExplorer.FilterBar`'s `fields`.
 */
export function useThreadsFilterBarFields({
  capabilities,
  suggestions,
}: UseThreadsFilterBarFieldsOptions): FilterBarField[] {
  const { withTimeToFirstChunk, withTimeToFirstToken } = resolveThreadsSupport(capabilities);
  const { entityNames, environments } = suggestions;

  // Memoized for correctness: static suggestion lists become the value editor's Combobox
  // `items`, which loops if handed a new array on every render.
  return useMemo(
    () => [
      FILTER_BAR_TIME_RANGE_FIELD,
      ...createThreadFilterBarFields({ withTimeToFirstChunk, withTimeToFirstToken, entityNames, environments }),
    ],
    [withTimeToFirstChunk, withTimeToFirstToken, entityNames, environments],
  );
}
