import type { MetricsActivityData } from '@mastra/react/hooks/metrics';
import type { ReactNode } from 'react';
import type { TimeRange } from '../drilldown';
import { activityBuckets } from '../lib/activity-buckets';
import { EDGE_BUCKET_AXIS } from '../lib/chart-axis';
import { CHART_COLORS } from '../lib/chart-colors';
import { formatPercent } from '../lib/chart-format';
import { bucketPlan, bucketWindow } from '../lib/metrics-buckets';
import { OpenErrorsInLogsButton } from './card-action-buttons';
import { ChartArea } from './chart-area';
import { ChartCard } from './chart-card';
import type { ChartCardProps } from './chart-card';
import { MetricsCard } from '@/ds/components/MetricsCard';
import { MetricsLineChart, MetricsLineChartLegend } from '@/ds/components/MetricsLineChart';

const SERIES = [{ dataKey: 'failureRate', label: 'Failed runs', color: CHART_COLORS.error }];

const axisPercent = (ratio: number) => `${Math.round(ratio * 100)}%`;

export type FailureRateCardProps<V extends string = string> = {
  /** Called from the "View errors in Logs" button. */
  onViewErrors?: () => void;
  /** Switches to a sibling view from the title (Agent runs uses it). */
  titleMenu?: ChartCardProps<V>['titleMenu'];
  /** `failureRateTotal(activity)` once the activity has loaded; `<ChartCardTotalSkeleton />` while it loads. */
  total?: ChartCardProps['total'];
  /**
   * `FailureRateCardBody` once the activity has loaded, `FailureRateCardBodySkeleton` while it loads,
   * a `ChartCardError` on failure.
   */
  children: ReactNode;
};

/**
 * Share of agent runs that failed, per bucket. The host renders this one card in every state, so its
 * menu and button stay put while the activity loads, and fills its body; while a new range loads over
 * it, it wraps the card in `CardUpdating`.
 */
export function FailureRateCard<V extends string = string>({
  onViewErrors,
  titleMenu,
  total,
  children,
}: FailureRateCardProps<V>) {
  return (
    <ChartCard
      title="Failure rate"
      titleMenu={titleMenu}
      actions={onViewErrors && <OpenErrorsInLogsButton onClick={onViewErrors} />}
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

export type FailureRateCardBodyProps = {
  /** The page's activity, from `useMetricsActivity`. */
  activity: MetricsActivityData;
  /** Called with the time range of the clicked point. */
  onTimeRangeClick?: (range: TimeRange) => void;
};

/** The chart once the activity has loaded; a point opens the failed runs' traces. */
export function FailureRateCardBody({ activity, onTimeRangeClick }: FailureRateCardBodyProps) {
  const data = activityBuckets(activity);
  const { stepHours } = bucketPlan(activity.window.start, activity.window.end);
  const runs = data.reduce((sum, b) => sum + b.completed + b.failed, 0);
  const failed = data.reduce((sum, b) => sum + b.failed, 0);
  // With nothing failed, the axis would fall back to 0-4 (400%); a share tops out at 100%.
  const yDomain: [number, number] | undefined = failed === 0 ? [0, 1] : undefined;

  return (
    <ChartArea isEmpty={runs === 0}>
      <MetricsLineChart
        lineStyle="thin"
        data={data}
        series={SERIES}
        height="fill"
        xLabels="edges"
        showLegend={false}
        valueFormatter={formatPercent}
        axisFormatter={axisPercent}
        yDomain={yDomain}
        onBucketClick={onTimeRangeClick && (row => onTimeRangeClick(bucketWindow(Number(row.ts), stepHours)))}
        {...EDGE_BUCKET_AXIS}
      />
    </ChartArea>
  );
}

/** The chart while the host loads the activity. */
export function FailureRateCardBodySkeleton() {
  return (
    <ChartArea>
      <MetricsLineChart data={[]} series={SERIES} height="fill" showLegend={false} isLoading />
    </ChartArea>
  );
}
