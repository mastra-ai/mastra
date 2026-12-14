import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { useMemo } from 'react';
import { createThreadFilterBarFields } from '../thread-filters';
import type { FilterBarField } from '@/ds/components/FilterBar';
import { FILTER_BAR_TIME_RANGE_FIELD } from '@/ds/components/FilterBar/filter-bar-time-range';

const NO_SUGGESTIONS: string[] = [];

export type UseThreadsFilterBarFieldsOptions = {
  /** The store's capabilities (`useObservabilityCapabilities`); `undefined` while they load. */
  capabilities?: GetObservabilityCapabilitiesResponse;
  /** The entity names the fields suggest (`useEntityNames` from `@mastra/react/hooks/traces`); none while they load. */
  entityNames?: string[];
  /** The environments the fields suggest (`useEnvironments` from `@mastra/react/hooks/traces`); none while they load. */
  environments?: string[];
};

/**
 * The fields the threads filter bar offers: the time range plus the fields `queryTraceThreads()` accepts, with the
 * host's suggestions. Streaming timings are only included when the store declares them. Pass the result as
 * `ThreadsExplorer.FilterBar`'s `fields`.
 */
export function useThreadsFilterBarFields({
  capabilities,
  entityNames = NO_SUGGESTIONS,
  environments = NO_SUGGESTIONS,
}: UseThreadsFilterBarFieldsOptions): FilterBarField[] {
  const withTimeToFirstChunk = capabilities?.capabilities.traceQueryTimeToFirstChunk ?? false;
  const withTimeToFirstToken = capabilities?.capabilities.traceQueryTimeToFirstToken ?? false;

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
