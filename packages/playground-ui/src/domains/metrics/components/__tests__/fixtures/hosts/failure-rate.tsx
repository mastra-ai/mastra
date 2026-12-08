import { useMetricsActivity } from '@mastra/react/hooks/metrics';
import type { MetricsActivityData } from '@mastra/react/hooks/metrics';
import type { UseQueryResult } from '@tanstack/react-query';
import { CardUpdating } from '../../../../components/card-updating';
import { ChartCardTotalSkeleton } from '../../../../components/chart-card';
import { ChartCardError } from '../../../../components/chart-card-error';
import {
  FailureRateCard,
  FailureRateCardBody,
  FailureRateCardBodySkeleton,
} from '../../../../components/failure-rate-card';
import type { TimeRange } from '../../../../drilldown';
import { useMetricsFilters } from '../../../../hooks/use-metrics-filters';
import { failureRateTotal } from '../../../../lib/card-totals';

export type FailureRateProps = {
  /** Called from the "View errors in logs" button. */
  onViewErrors?: () => void;
  /** Called with the time range of the clicked point, for its failed runs. */
  onTimeRangeClick?: (range: TimeRange) => void;
};

/** The share of agent runs that failed, on a card of its own. */
export function FailureRate({ onViewErrors, onTimeRangeClick }: FailureRateProps) {
  const activity = useMetricsActivity(useMetricsFilters());
  return (
    <CardUpdating updating={activity.isPlaceholderData}>
      <FailureRateState activity={activity} onViewErrors={onViewErrors} onTimeRangeClick={onTimeRangeClick} />
    </CardUpdating>
  );
}

/** The one card in every state of the activity. */
function FailureRateState({
  activity,
  onViewErrors,
  onTimeRangeClick,
}: FailureRateProps & { activity: UseQueryResult<MetricsActivityData> }) {
  if (activity.isPending) {
    return (
      <FailureRateCard onViewErrors={onViewErrors} total={<ChartCardTotalSkeleton />}>
        <FailureRateCardBodySkeleton />
      </FailureRateCard>
    );
  }
  if (activity.isError) {
    return (
      <FailureRateCard onViewErrors={onViewErrors}>
        <ChartCardError />
      </FailureRateCard>
    );
  }
  return (
    <FailureRateCard onViewErrors={onViewErrors} total={failureRateTotal(activity.data)}>
      <FailureRateCardBody activity={activity.data} onTimeRangeClick={onTimeRangeClick} />
    </FailureRateCard>
  );
}
