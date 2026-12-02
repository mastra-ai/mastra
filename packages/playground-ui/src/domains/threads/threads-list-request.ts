import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import type { ThreadQueryArgs } from '@mastra/react/hooks/traces';
import { buildThreadQueryWhere } from './thread-filters';
import type { ObservabilityListFilters } from '@/domains/observability/hooks/use-observability-list-filters';

/** What the store's thread queries support, from its capabilities. */
export function resolveThreadsSupport(capabilities: GetObservabilityCapabilitiesResponse) {
  return {
    withTimeToFirstChunk: capabilities.capabilities.traceQueryTimeToFirstChunk,
    withTimeToFirstToken: capabilities.capabilities.traceQueryTimeToFirstToken,
  };
}

export type ThreadsSupport = ReturnType<typeof resolveThreadsSupport>;

export type ThreadsListQueryFilters = Pick<ObservabilityListFilters, 'timeRange' | 'tokens' | 'groups' | 'sort'>;

/**
 * The `queryTraceThreads()` request for the list's filters: the threads with trace activity in the window,
 * like the traces list for the same chip, by start time. Conditions the store can't run are left out.
 * The host loads it with `useThreadsListSource`.
 */
export function buildThreadsListQuery(filters: ThreadsListQueryFilters, support: ThreadsSupport): ThreadQueryArgs {
  const where = buildThreadQueryWhere(filters.tokens, filters.groups, support);
  return {
    timeRange: { traces: filters.timeRange },
    orderBy: [{ field: 'startedAt', direction: filters.sort.direction }],
    ...(where ? { where } : {}),
  };
}
