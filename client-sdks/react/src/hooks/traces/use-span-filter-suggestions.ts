import { useMemo } from 'react';
import { useMastraClient } from '../../mastra-client-context';
import { useEntityNames } from './use-entity-names';
import { useEnvironments } from './use-environments';
import { createTraceQueryValuesResolver } from './use-trace-metadata-filter-fields';
import type { TraceQueryDiscoveryTimeRange, TraceQueryValuesResolver } from './use-trace-metadata-filter-fields';

/** Pick lists offer an empty list while the names load. */
const NO_NAMES: string[] = [];

export type UseSpanFilterSuggestionsArgs = {
  /** The window field values are looked up in. */
  timeRange: TraceQueryDiscoveryTimeRange;
};

/** What a spans filter bar suggests (`useSpansFilterBarFields` in `@mastra/playground-ui`). */
export type SpanFilterSuggestions = {
  /** Names of every entity (agents, tools, workflows…) spans can come from. */
  entityNames: string[];
  environments: string[];
  /** A lazy resolver of the values observed on spans for a field. */
  resolveValues: (path: string) => TraceQueryValuesResolver;
};

/**
 * A spans filter bar's suggestions, through the Mastra client: the entity names, the environments, and a
 * resolver of the values observed on spans for a field in the window.
 */
export function useSpanFilterSuggestions({ timeRange }: UseSpanFilterSuggestionsArgs): SpanFilterSuggestions {
  const { data: entityNames = NO_NAMES } = useEntityNames();
  const { data: environments = NO_NAMES } = useEnvironments();
  const client = useMastraClient();

  // Memoized for correctness: the filter bar's fields (and their Combobox items) are rebuilt when it changes.
  const resolveValues = useMemo(
    () => (path: string) => createTraceQueryValuesResolver(client, timeRange, 'spans', path),
    [client, timeRange],
  );

  return { entityNames, environments, resolveValues };
}
