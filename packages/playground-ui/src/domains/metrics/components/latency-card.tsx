import { EntityType } from '@mastra/core/observability';
import type { LatencyEntity, MetricsLatencyData } from '@mastra/react/hooks/metrics';
import type { ReactNode } from 'react';
import type { TimeRange } from '../drilldown';
import { EDGE_BUCKET_AXIS } from '../lib/chart-axis';
import { CHART_COLORS } from '../lib/chart-colors';
import { formatAxisDuration, formatDuration } from '../lib/chart-format';
import { latencyBuckets } from '../lib/latency-buckets';
import { bucketWindow, intervalHours } from '../lib/metrics-buckets';
import { OpenInTracesButton } from './card-action-buttons';
import { ChartArea } from './chart-area';
import { ChartCard } from './chart-card';
import type { ChartCardProps } from './chart-card';
import { MetricsCard } from '@/ds/components/MetricsCard';
import type { MetricsLineChartSeries } from '@/ds/components/MetricsLineChart';
import { MetricsLineChart, MetricsLineChartLegend } from '@/ds/components/MetricsLineChart';

const ROOT_ENTITY: Record<LatencyEntity, EntityType> = {
  agents: EntityType.AGENT,
  workflows: EntityType.WORKFLOW_RUN,
  tools: EntityType.TOOL,
};

const SERIES: MetricsLineChartSeries[] = [
  { dataKey: 'p50', label: 'P50', color: CHART_COLORS.sky },
  { dataKey: 'p95', label: 'P95', color: CHART_COLORS.green, emphasis: true },
  { dataKey: 'p99', label: 'P99', color: CHART_COLORS.violet },
];

const TITLE: Record<LatencyEntity, string> = {
  agents: 'Agent latency',
  workflows: 'Workflow latency',
  tools: 'Tool latency',
};

const VIEWS = [
  { value: 'agents', label: TITLE.agents },
  { value: 'workflows', label: TITLE.workflows },
  { value: 'tools', label: TITLE.tools },
] as const;

export type LatencyCardProps = {
  /** The entity whose latency the host loads with `useMetricsLatency`, picked from the title. */
  entity: LatencyEntity;
  onEntityChange: (entity: LatencyEntity) => void;
  /** Called from the "View in Traces" button with the entity type of the open tab. */
  onViewTraces?: (entityType: EntityType) => void;
  /** `latencyTotal(latency)` once the latency has loaded; `<ChartCardTotalSkeleton />` while it loads. */
  total?: ChartCardProps['total'];
  /** `LatencyCardBody` once the latency has loaded, `LatencyCardBodySkeleton` while it loads, a `ChartCardError` on failure. */
  children: ReactNode;
};

/**
 * P50, P95 and P99 durations of agent runs, workflow runs or tool calls. The host renders this one
 * card in every state, so its entity menu and button stay put while the latency loads, and fills its
 * body; while a new range loads over it, it wraps the card in `CardUpdating`.
 */
export function LatencyCard({ entity, onEntityChange, onViewTraces, total, children }: LatencyCardProps) {
  return (
    <ChartCard
      title={TITLE[entity]}
      titleMenu={{ value: entity, onValueChange: onEntityChange, options: VIEWS }}
      actions={onViewTraces && <OpenInTracesButton onClick={() => onViewTraces(ROOT_ENTITY[entity])} />}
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

export type LatencyCardBodyProps = {
  /** The entity's latency, from `useMetricsLatency`. */
  latency: MetricsLatencyData;
  /** Called with the time range of the clicked point. */
  onTimeRangeClick?: (range: TimeRange) => void;
};

/** The chart once the latency has loaded; a point opens its traces. */
export function LatencyCardBody({ latency, onTimeRangeClick }: LatencyCardBodyProps) {
  const data = latencyBuckets(latency);
  // The latency chart keeps the API's 1h or 1d buckets, so a point opens that window.
  const step = intervalHours(latency.interval);
  const peak = Math.max(0, ...data.map(b => b.p95 ?? 0));

  return (
    <ChartArea isEmpty={peak === 0}>
      <MetricsLineChart
        lineStyle="thin"
        data={data}
        series={SERIES}
        height="fill"
        xLabels="edges"
        showLegend={false}
        valueFormatter={formatDuration}
        axisFormatter={formatAxisDuration}
        onBucketClick={onTimeRangeClick && (row => onTimeRangeClick(bucketWindow(Number(row.ts), step)))}
        {...EDGE_BUCKET_AXIS}
      />
    </ChartArea>
  );
}

/** The chart while the host loads the latency. */
export function LatencyCardBodySkeleton() {
  return (
    <ChartArea>
      <MetricsLineChart data={[]} series={SERIES} height="fill" showLegend={false} isLoading />
    </ChartArea>
  );
}
