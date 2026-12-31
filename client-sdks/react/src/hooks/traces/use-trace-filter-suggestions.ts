import type { EntityType } from '@mastra/core/observability';
import { useMemo } from 'react';
import { useMastraClient } from '../../mastra-client-context';
import { useEntityNames } from './use-entity-names';
import { useEnvironments } from './use-environments';
import { createTraceQueryValuesResolver } from './use-trace-metadata-filter-fields';
import type { TraceQueryDiscoveryTimeRange, TraceQueryValuesResolver } from './use-trace-metadata-filter-fields';

/** Where a field's values are looked up: on traces, or on their spans, scores or feedback. */
export type TraceQueryValuesScope = Parameters<typeof createTraceQueryValuesResolver>[2];

/** Pick lists offer an empty list while the names load. */
const NO_NAMES: string[] = [];

export type UseTraceFilterSuggestionsArgs = {
  /** The root entity type the filters select: its names are suggested, or every root entity's without one. */
  entityType?: `${EntityType}`;
  /** The window field values are looked up in. */
  timeRange: TraceQueryDiscoveryTimeRange;
  /** The store runs trace queries, so the values observed for a field can be looked up. */
  withValues: boolean;
};

/** What a traces filter bar suggests (`TracesExplorer.FilterBar`'s `suggestions` in `@mastra/playground-ui`). */
export type TraceFilterSuggestions = {
  /** Names of the root entities (agents, workflows…) the filters can pick from. */
  rootEntityNames: string[];
  environments: string[];
  /** A lazy resolver of the values observed for a field; absent when the store can't look them up. */
  resolveValues?: (scope: TraceQueryValuesScope, path: string) => TraceQueryValuesResolver;
};

/**
 * A traces filter bar's suggestions, through the Mastra client: the root entity names (of the selected entity
 * type), the environments, and a resolver of the values observed for a field in the window.
 */
export function useTraceFilterSuggestions({
  entityType,
  timeRange,
  withValues,
}: UseTraceFilterSuggestionsArgs): TraceFilterSuggestions {
  const { data: rootEntityNames = NO_NAMES } = useEntityNames({ entityType, rootOnly: true });
  const { data: environments = NO_NAMES } = useEnvironments();
  const client = useMastraClient();

  // Memoized for correctness: the filter bar's fields (and their Combobox items) are rebuilt when it changes.
  const resolveValues = useMemo(
    () =>
      withValues
        ? (scope: TraceQueryValuesScope, path: string) => createTraceQueryValuesResolver(client, timeRange, scope, path)
        : undefined,
    [withValues, client, timeRange],
  );

  return { rootEntityNames, environments, resolveValues };
}
