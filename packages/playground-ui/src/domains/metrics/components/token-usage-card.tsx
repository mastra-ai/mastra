import type { MetricsActivityData } from '@mastra/react/hooks/metrics';
import type { ReactNode } from 'react';
import type { TimeRange } from '../drilldown';
import { activityBuckets } from '../lib/activity-buckets';
import { EDGE_BUCKET_AXIS } from '../lib/chart-axis';
import { CHART_COLORS } from '../lib/chart-colors';
import { formatAxisCount, formatAxisUsd, formatCount, formatUsd } from '../lib/chart-format';
import { bucketPlan, bucketWindow } from '../lib/metrics-buckets';
import { OpenInTracesButton } from './card-action-buttons';
import { ChartArea } from './chart-area';
import { ChartCard } from './chart-card';
import type { ChartCardProps } from './chart-card';
import { MetricsCard } from '@/ds/components/MetricsCard';
import { MetricsLineChartLegend } from '@/ds/components/MetricsLineChart';
import type { MetricsLineChartSeries } from '@/ds/components/MetricsLineChart';
import { MetricsStackedBarChart } from '@/ds/components/MetricsStackedBarChart';

export type TokenUsageView = 'tokens' | 'cost';

const TOKEN_SERIES: MetricsLineChartSeries[] = [
  { dataKey: 'input', label: 'Input', color: CHART_COLORS.green },
  { dataKey: 'cacheRead', label: 'Cache read', color: CHART_COLORS.violet },
  { dataKey: 'output', label: 'Output', color: CHART_COLORS.sky },
];
const COST_SERIES: MetricsLineChartSeries[] = [{ dataKey: 'cost', label: 'Cost', color: CHART_COLORS.green }];

const TITLE: Record<TokenUsageView, string> = {
  tokens: 'Token usage',
  cost: 'Model cost',
};

const VIEWS = [
  { value: 'tokens', label: TITLE.tokens },
  { value: 'cost', label: TITLE.cost },
] as const;

/** What the card shows in every state: the view picked from its title, and its "View in Traces" button. */
export type TokenUsageCardStateProps = {
  view: TokenUsageView;
  onViewChange: (view: TokenUsageView) => void;
  /** Called from the "View in Traces" button. */
  onViewTraces?: () => void;
};

export type TokenUsageCardProps = TokenUsageCardStateProps & {
  /** `tokenUsageTotal(activity, view)` once the activity has loaded; `<ChartCardTotalSkeleton />` while it loads. */
  total?: ChartCardProps['total'];
  /**
   * `TokenUsageCardBody` once the activity has loaded, `TokenUsageCardBodySkeleton` while it loads, a
   * `ChartCardError` on failure.
   */
  children: ReactNode;
};

const seriesOf = (view: TokenUsageView) => (view === 'tokens' ? TOKEN_SERIES : COST_SERIES);

/**
 * Tokens (input, cache reads, output) or model cost per bucket. The host renders this one card in
 * every state, so its view menu and buttons stay put while the activity loads, and fills its body;
 * while a new range loads over it, it wraps the card in `CardUpdating`.
 */
export function TokenUsageCard({ view, onViewChange, onViewTraces, total, children }: TokenUsageCardProps) {
  return (
    <ChartCard
      title={TITLE[view]}
      titleMenu={{ value: view, onValueChange: onViewChange, options: VIEWS }}
      actions={onViewTraces && <OpenInTracesButton onClick={onViewTraces} />}
      toolbar={
        <MetricsCard.Toolbar>
          <MetricsLineChartLegend series={seriesOf(view)} />
        </MetricsCard.Toolbar>
      }
      total={total}
    >
      {children}
    </ChartCard>
  );
}

export type TokenUsageCardBodyProps = {
  /** The page's activity, from `useMetricsActivity`. */
  activity: MetricsActivityData;
  view: TokenUsageView;
  /** Called with the time range of the clicked bar. */
  onTimeRangeClick?: (range: TimeRange) => void;
};

/** The chart once the activity has loaded; a bar opens its traces. */
export function TokenUsageCardBody({ activity, view, onTimeRangeClick }: TokenUsageCardBodyProps) {
  const data = activityBuckets(activity);
  const { stepHours } = bucketPlan(activity.window.start, activity.window.end);
  const tokens = data.reduce((sum, b) => sum + b.input + b.cacheRead + b.output, 0);
  const cost = data.reduce((sum, b) => sum + b.cost, 0);
  const isTokens = view === 'tokens';

  return (
    <ChartArea isEmpty={tokens === 0 && cost === 0}>
      <MetricsStackedBarChart
        data={data}
        series={seriesOf(view)}
        height="fill"
        xLabels="edges"
        showLegend={false}
        valueFormatter={isTokens ? formatCount : formatUsd}
        axisFormatter={isTokens ? formatAxisCount : formatAxisUsd}
        onBucketClick={onTimeRangeClick && (row => onTimeRangeClick(bucketWindow(Number(row.ts), stepHours)))}
        {...EDGE_BUCKET_AXIS}
      />
    </ChartArea>
  );
}

/** The chart while the host loads the activity. */
export function TokenUsageCardBodySkeleton({ view }: Pick<TokenUsageCardBodyProps, 'view'>) {
  return (
    <ChartArea>
      <MetricsStackedBarChart data={[]} series={seriesOf(view)} height="fill" showLegend={false} isLoading />
    </ChartArea>
  );
}
