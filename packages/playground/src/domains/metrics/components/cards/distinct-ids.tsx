import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { SessionExpired } from '@mastra/playground-ui/domains/auth/components/session-expired';
import { CardUpdating } from '@mastra/playground-ui/domains/metrics/components/card-updating';
import {
  DISTINCT_IDS_TITLE,
  DistinctIdsCard,
  DistinctIdsCardError,
  DistinctIdsCardSkeleton,
} from '@mastra/playground-ui/domains/metrics/components/distinct-ids/distinct-ids-card';
import { TraceAggregateCardUnsupportedFilter } from '@mastra/playground-ui/domains/metrics/components/trace-aggregate-card';
import type { DrilldownScope } from '@mastra/playground-ui/domains/metrics/drilldown';
import { useMetricsFilters } from '@mastra/playground-ui/domains/metrics/hooks/use-metrics-filters';
import { traceAggregateGate } from '@mastra/playground-ui/domains/metrics/lib/aggregate-gates';
import type { TraceAggregateScope } from '@mastra/playground-ui/domains/metrics/lib/aggregate-gates';
import { distinctIdsRequests } from '@mastra/playground-ui/domains/metrics/lib/distinct-ids';
import { useMetricsDistinctIds } from '@mastra/react/hooks/metrics';

export type DistinctIdsProps = {
  /** The store's capabilities: the card needs trace aggregates. */
  capabilities: GetObservabilityCapabilitiesResponse;
  /** Called with the time range of the clicked bucket. */
  onTimeRangeClick: (scope: DrilldownScope) => void;
};

/**
 * Distinct resource, thread, user and session ids. Hidden on a server without trace aggregates; a
 * note when a page filter has no trace equivalent, rather than numbers that ignore it.
 */
export function DistinctIds({ capabilities, onTimeRangeClick }: DistinctIdsProps) {
  const gate = traceAggregateGate(capabilities, useMetricsFilters());
  if (gate.status === 'unavailable') return null;
  if (gate.status === 'unsupported-filter') {
    return (
      <TraceAggregateCardUnsupportedFilter title={DISTINCT_IDS_TITLE} unsupportedFields={gate.unsupportedFields} />
    );
  }
  return <LoadedDistinctIds scope={gate.scope} onTimeRangeClick={onTimeRangeClick} />;
}

function LoadedDistinctIds({
  scope,
  onTimeRangeClick,
}: Pick<DistinctIdsProps, 'onTimeRangeClick'> & { scope: TraceAggregateScope }) {
  const ids = useMetricsDistinctIds(distinctIdsRequests(scope));

  if (ids.isLoading) return <DistinctIdsCardSkeleton />;
  if (ids.error)
    return (
      <DistinctIdsCardError
        sessionExpired={<SessionExpired />}
        error={ids.error}
        onRetry={ids.retry}
        totals={ids.data?.totals}
      />
    );
  // The totals failed while the series is still in flight: the failure shows once both settle.
  if (!ids.data) return <DistinctIdsCardSkeleton />;
  return (
    <CardUpdating updating={ids.isUpdating}>
      <DistinctIdsCard
        scope={scope}
        totals={ids.data.totals}
        series={ids.data.series}
        onTimeRangeClick={onTimeRangeClick}
      />
    </CardUpdating>
  );
}
