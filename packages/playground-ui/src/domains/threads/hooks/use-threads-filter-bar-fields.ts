import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import { useEntityNames, useEnvironments } from '@mastra/react/hooks/traces';
import { useMemo } from 'react';
import { createThreadFilterBarFields } from '../thread-filters';
import type { FilterBarField } from '@/ds/components/FilterBar';
import { FILTER_BAR_TIME_RANGE_FIELD } from '@/ds/components/FilterBar/filter-bar-time-range';

const NO_SUGGESTIONS: string[] = [];

/**
 * The fields the threads filter bar offers, through the Mastra client: the time range plus the fields
 * `queryTraceThreads()` accepts, with the entity names and environments it suggests. Streaming timings
 * are only included when the store records them. Pass the result as `ThreadsExplorer.FilterBar`'s `fields`.
 */
export function useThreadsFilterBarFields(): FilterBarField[] {
  const { data: capabilities } = useObservabilityCapabilities();
  const withTimeToFirstChunk = capabilities?.capabilities.traceQueryTimeToFirstChunk ?? false;
  const withTimeToFirstToken = capabilities?.capabilities.traceQueryTimeToFirstToken ?? false;
  const { data: entityNames = NO_SUGGESTIONS } = useEntityNames();
  const { data: environments = NO_SUGGESTIONS } = useEnvironments();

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
