import {
  AGENT_RUNS_VIEWS,
  AgentRunsCard,
  AgentRunsCardBody,
  AgentRunsCardBodySkeleton,
} from '@mastra/playground-ui/domains/metrics/components/agent-runs-card';
import type { AgentRunsView } from '@mastra/playground-ui/domains/metrics/components/agent-runs-card';
import { CardUpdating } from '@mastra/playground-ui/domains/metrics/components/card-updating';
import { ChartCardTotalSkeleton } from '@mastra/playground-ui/domains/metrics/components/chart-card';
import { ChartCardError } from '@mastra/playground-ui/domains/metrics/components/chart-card-error';
import {
  FailureRateCard,
  FailureRateCardBody,
  FailureRateCardBodySkeleton,
} from '@mastra/playground-ui/domains/metrics/components/failure-rate-card';
import type { FailureRateCardProps } from '@mastra/playground-ui/domains/metrics/components/failure-rate-card';
import type { TimeRange } from '@mastra/playground-ui/domains/metrics/drilldown';
import { useMetricsFilters } from '@mastra/playground-ui/domains/metrics/hooks/use-metrics-filters';
import { agentRunsTotal, failureRateTotal } from '@mastra/playground-ui/domains/metrics/lib/card-totals';
import { useMetricsActivity } from '@mastra/react/hooks/metrics';
import type { MetricsActivityData } from '@mastra/react/hooks/metrics';
import type { UseQueryResult } from '@tanstack/react-query';
import { useState } from 'react';

export type AgentRunsProps = {
  /** Called with the time range of the clicked column (Agent runs). */
  onTimeRangeClick: (range: TimeRange) => void;
  /** Called with the time range of the clicked point (Failure rate), for its failed runs. */
  onFailureTimeRangeClick: (range: TimeRange) => void;
  /** Called from the "View errors in logs" button (Failure rate). */
  onViewErrors?: () => void;
};

/** Completed and failed agent runs, or the share that failed; the title switches between them. */
export function AgentRuns(props: AgentRunsProps) {
  const [view, setView] = useState<AgentRunsView>('runs');
  if (view === 'failure') return <FailureRate {...props} onViewChange={setView} />;
  return <Runs {...props} onViewChange={setView} />;
}

type ViewProps = AgentRunsProps & { onViewChange: (view: AgentRunsView) => void };

type StateProps = ViewProps & { activity: UseQueryResult<MetricsActivityData> };

/** Each view reads the activity itself, so opening one refreshes it. */
function Runs(props: ViewProps) {
  const activity = useMetricsActivity(useMetricsFilters());
  return (
    <CardUpdating updating={activity.isPlaceholderData}>
      <RunsState {...props} activity={activity} />
    </CardUpdating>
  );
}

function FailureRate(props: ViewProps) {
  const activity = useMetricsActivity(useMetricsFilters());
  return (
    <CardUpdating updating={activity.isPlaceholderData}>
      <FailureRateState {...props} activity={activity} />
    </CardUpdating>
  );
}

/** The one Agent runs card in every state of the activity, so its view menu stays open while it loads. */
function RunsState({ activity, onTimeRangeClick, onViewChange }: StateProps) {
  if (activity.isPending) {
    return (
      <AgentRunsCard onViewChange={onViewChange} total={<ChartCardTotalSkeleton />}>
        <AgentRunsCardBodySkeleton />
      </AgentRunsCard>
    );
  }
  if (activity.isError) {
    return (
      <AgentRunsCard onViewChange={onViewChange}>
        <ChartCardError />
      </AgentRunsCard>
    );
  }
  return (
    <AgentRunsCard onViewChange={onViewChange} total={agentRunsTotal(activity.data)}>
      <AgentRunsCardBody activity={activity.data} onTimeRangeClick={onTimeRangeClick} />
    </AgentRunsCard>
  );
}

/** The one Failure rate card in every state of the activity. */
function FailureRateState({ activity, onFailureTimeRangeClick, onViewErrors, onViewChange }: StateProps) {
  const card: Pick<FailureRateCardProps<AgentRunsView>, 'onViewErrors' | 'titleMenu'> = {
    onViewErrors,
    titleMenu: { value: 'failure', onValueChange: onViewChange, options: AGENT_RUNS_VIEWS },
  };
  if (activity.isPending) {
    return (
      <FailureRateCard {...card} total={<ChartCardTotalSkeleton />}>
        <FailureRateCardBodySkeleton />
      </FailureRateCard>
    );
  }
  if (activity.isError) {
    return (
      <FailureRateCard {...card}>
        <ChartCardError />
      </FailureRateCard>
    );
  }
  return (
    <FailureRateCard {...card} total={failureRateTotal(activity.data)}>
      <FailureRateCardBody activity={activity.data} onTimeRangeClick={onFailureTimeRangeClick} />
    </FailureRateCard>
  );
}
