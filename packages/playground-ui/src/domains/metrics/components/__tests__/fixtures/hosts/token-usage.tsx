import { useMetricsActivity } from '@mastra/react/hooks/metrics';
import type { MetricsActivityData } from '@mastra/react/hooks/metrics';
import type { UseQueryResult } from '@tanstack/react-query';
import { useState } from 'react';
import { CardUpdating } from '../../../../components/card-updating';
import { ChartCardTotalSkeleton } from '../../../../components/chart-card';
import { ChartCardError } from '../../../../components/chart-card-error';
import {
  TokenUsageCard,
  TokenUsageCardBody,
  TokenUsageCardBodySkeleton,
} from '../../../../components/token-usage-card';
import type { TokenUsageCardStateProps, TokenUsageView } from '../../../../components/token-usage-card';
import type { TimeRange } from '../../../../drilldown';
import { useMetricsFilters } from '../../../../hooks/use-metrics-filters';
import { tokenUsageTotal } from '../../../../lib/card-totals';

export type TokenUsageProps = {
  onViewTraces?: () => void;
  onTimeRangeClick?: (range: TimeRange) => void;
};

/** Tokens or model cost per bucket, from the page's activity. */
export function TokenUsage({ onViewTraces, onTimeRangeClick }: TokenUsageProps) {
  const [view, setView] = useState<TokenUsageView>('tokens');
  const activity = useMetricsActivity(useMetricsFilters());
  return (
    <CardUpdating updating={activity.isPlaceholderData}>
      <TokenUsageState
        view={view}
        onViewChange={setView}
        onViewTraces={onViewTraces}
        activity={activity}
        onTimeRangeClick={onTimeRangeClick}
      />
    </CardUpdating>
  );
}

type StateProps = TokenUsageCardStateProps &
  Pick<TokenUsageProps, 'onTimeRangeClick'> & { activity: UseQueryResult<MetricsActivityData> };

/** The one card in every state of the activity, so its view menu stays open while it loads. */
function TokenUsageState({ activity, onTimeRangeClick, ...card }: StateProps) {
  if (activity.isPending) {
    return (
      <TokenUsageCard {...card} total={<ChartCardTotalSkeleton />}>
        <TokenUsageCardBodySkeleton view={card.view} />
      </TokenUsageCard>
    );
  }
  if (activity.isError) {
    return (
      <TokenUsageCard {...card}>
        <ChartCardError />
      </TokenUsageCard>
    );
  }
  return (
    <TokenUsageCard {...card} total={tokenUsageTotal(activity.data, card.view)}>
      <TokenUsageCardBody activity={activity.data} view={card.view} onTimeRangeClick={onTimeRangeClick} />
    </TokenUsageCard>
  );
}
