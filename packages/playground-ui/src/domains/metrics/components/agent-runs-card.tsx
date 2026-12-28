import type { MetricsActivityData } from '@mastra/react/hooks/metrics';
import type { ReactNode } from 'react';
import type { TimeRange } from '../drilldown';
import { activityBuckets } from '../lib/activity-buckets';
import { EDGE_BUCKET_AXIS } from '../lib/chart-axis';
import { CHART_COLORS } from '../lib/chart-colors';
import { formatCount } from '../lib/chart-format';
import { bucketPlan, bucketWindow } from '../lib/metrics-buckets';
import { ChartArea } from './chart-area';
import { ChartCard } from './chart-card';
import type { ChartCardProps } from './chart-card';
import { MetricsCard } from '@/ds/components/MetricsCard';
import { MetricsLineChartLegend } from '@/ds/components/MetricsLineChart';
import { MetricsStackedBarChart } from '@/ds/components/MetricsStackedBarChart';

const SERIES = [
  { dataKey: 'completed', label: 'Completed', color: CHART_COLORS.green },
  { dataKey: 'failed', label: 'Failed', color: CHART_COLORS.error },
];

/** The card's two views, picked from its title: runs per bucket (`AgentRunsCard`) or the share that failed (`FailureRateCard`). */
export type AgentRunsView = 'runs' | 'failure';

/** The views' menu, for `AgentRunsCard` and `FailureRateCard` alike. */
export const AGENT_RUNS_VIEWS = [
  { value: 'runs', label: 'Agent runs' },
  { value: 'failure', label: 'Failure rate' },
] as const satisfies readonly { value: AgentRunsView; label: string }[];

export type AgentRunsCardProps = {
  /** Switches to the failure rate (`FailureRateCard`) from the title. */
  onViewChange: (view: AgentRunsView) => void;
  /** `agentRunsTotal(activity)` once the activity has loaded; `<ChartCardTotalSkeleton />` while it loads. */
  total?: ChartCardProps['total'];
  /**
   * `AgentRunsCardBody` once the activity has loaded, `AgentRunsCardBodySkeleton` while it loads, a
   * `ChartCardError` on failure.
   */
  children: ReactNode;
};

/**
 * Completed and failed agent runs per bucket. The host renders this one card in every state, so its
 * view menu stays put while the activity loads, and fills its body; while a new range loads over it,
 * it wraps the card in `CardUpdating`.
 */
export function AgentRunsCard({ onViewChange, total, children }: AgentRunsCardProps) {
  return (
    <ChartCard
      title="Agent runs"
      titleMenu={{ value: 'runs', onValueChange: onViewChange, options: AGENT_RUNS_VIEWS }}
      toolbar={
        <MetricsCard.Toolbar>
          <MetricsLineChartLegend series={SERIES} />
        </MetricsCard.Toolbar>
      }
      total={total}
    >
      {children}
    </ChartCard>
  );
}

export type AgentRunsCardBodyProps = {
  /** The page's activity, from `useMetricsActivity`. */
  activity: MetricsActivityData;
  /** Called with the time range of the clicked column. */
  onTimeRangeClick?: (range: TimeRange) => void;
};

/** The chart once the activity has loaded; a column opens its agent traces. */
export function AgentRunsCardBody({ activity, onTimeRangeClick }: AgentRunsCardBodyProps) {
  const data = activityBuckets(activity);
  const { stepHours } = bucketPlan(activity.window.start, activity.window.end);
  const total = data.reduce((sum, b) => sum + b.completed + b.failed, 0);

  return (
    <ChartArea isEmpty={total === 0}>
      <MetricsStackedBarChart
        data={data}
        series={SERIES}
        height="fill"
        xLabels="edges"
        showLegend={false}
        valueFormatter={formatCount}
        onBucketClick={onTimeRangeClick && (row => onTimeRangeClick(bucketWindow(Number(row.ts), stepHours)))}
        {...EDGE_BUCKET_AXIS}
      />
    </ChartArea>
  );
}

/** The chart while the host loads the activity. */
export function AgentRunsCardBodySkeleton() {
  return (
    <ChartArea>
      <MetricsStackedBarChart data={[]} series={SERIES} height="fill" showLegend={false} isLoading />
    </ChartArea>
  );
}
