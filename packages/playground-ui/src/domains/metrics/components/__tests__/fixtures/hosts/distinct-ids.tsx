import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import { useMetricsDistinctIds } from '@mastra/react/hooks/metrics';
import { CardUpdating } from '../../../../components/card-updating';
import {
  DISTINCT_IDS_TITLE,
  DistinctIdsCard,
  DistinctIdsCardError,
  DistinctIdsCardSkeleton,
} from '../../../../components/distinct-ids/distinct-ids-card';
import {
  TraceAggregateCardSkeleton,
  TraceAggregateCardUnsupportedFilter,
} from '../../../../components/trace-aggregate-card';
import type { DrilldownScope } from '../../../../drilldown';
import { useMetricsFilters } from '../../../../hooks/use-metrics-filters';
import { traceAggregateGate } from '../../../../lib/aggregate-gates';
import type { TraceAggregateScope } from '../../../../lib/aggregate-gates';
import { distinctIdsRequests } from '../../../../lib/distinct-ids';
import { SessionExpired } from '@/domains/auth/components/session-expired';

export type DistinctIdsProps = {
  /** Called with the time range of the clicked bucket. */
  onTimeRangeClick?: (scope: DrilldownScope) => void;
};

/**
 * Distinct resource, thread, user and session ids. Hidden on a server without trace aggregates; a
 * note when a page filter has no trace equivalent, rather than numbers that ignore it.
 */
export function DistinctIds({ onTimeRangeClick }: DistinctIdsProps) {
  const capabilities = useObservabilityCapabilities();
  if (capabilities.isPending) return <TraceAggregateCardSkeleton title={DISTINCT_IDS_TITLE} />;
  return <GatedDistinctIds capabilities={capabilities.data} onTimeRangeClick={onTimeRangeClick} />;
}

/** The card once the capabilities are known (`undefined` when they failed to load: hidden). */
function GatedDistinctIds({
  capabilities,
  onTimeRangeClick,
}: DistinctIdsProps & { capabilities: GetObservabilityCapabilitiesResponse | undefined }) {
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
