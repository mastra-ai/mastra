import type { AggregateTracesResponse } from '@mastra/client-js';
import type { ReactNode } from 'react';
import type { DrilldownScope } from '../../drilldown';
import type { TraceAggregateScope } from '../../lib/aggregate-gates';
import { EDGE_BUCKET_AXIS } from '../../lib/chart-axis';
import { formatAxisCount, formatCount } from '../../lib/chart-format';
import { DISTINCT_IDS } from '../../lib/distinct-ids';
import { bucketWindow, intervalHours } from '../../lib/metrics-buckets';
import { bucketTraceAggregateRows } from '../../lib/trace-aggregate';
import type { TraceAggregateRow } from '../../lib/trace-aggregate';
import { ChartArea } from '../chart-area';
import { ChartCard, ChartCardSkeleton } from '../chart-card';
import { ChartCardError } from '../chart-card-error';
import { MetricsCard } from '@/ds/components/MetricsCard';
import { MetricsLineChart, MetricsLineChartLegend } from '@/ds/components/MetricsLineChart';
import type { MetricsLineChartSeries } from '@/ds/components/MetricsLineChart';

type Id = (typeof DISTINCT_IDS)[number];

export const DISTINCT_IDS_TITLE = 'Resources and threads';

function count(row: TraceAggregateRow | undefined, id: Id) {
  return row?.measures[id.measure] ?? 0;
}

/** Only the ids this project sets get a line; the rest would sit flat at zero. */
const shownIds = (totals: AggregateTracesResponse | undefined) =>
  DISTINCT_IDS.filter(id => count(totals?.rows[0], id) > 0);

const linesOf = (shown: Id[]): MetricsLineChartSeries[] =>
  shown.map((id, i) => ({ dataKey: id.dataKey, label: id.label, color: id.color, emphasis: i === 0 }));

/** The legend, once the totals say which ids the project sets. */
function DistinctIdsLegend({ lines }: { lines: MetricsLineChartSeries[] }) {
  return (
    <MetricsCard.Toolbar>
      <MetricsLineChartLegend series={lines} />
    </MetricsCard.Toolbar>
  );
}

export type DistinctIdsCardProps = {
  /** The scope the requests ran over, for the buckets. */
  scope: TraceAggregateScope;
  /** The range totals, from `useMetricsDistinctIds`. */
  totals: AggregateTracesResponse;
  /** The per-bucket counts; `undefined` while they load under the totals, so the chart shows its skeleton. */
  series?: AggregateTracesResponse;
  /** Called with the time range of the clicked bucket. */
  onTimeRangeClick?: (scope: DrilldownScope) => void;
};

/**
 * Distinct resource, thread, user and session ids per bucket, with range totals from a second request.
 * While the totals load, the host renders `DistinctIdsCardSkeleton`; on failure, `DistinctIdsCardError`;
 * while a new scope loads over them, it wraps the card in `CardUpdating`.
 */
export function DistinctIdsCard({ scope, totals, series, onTimeRangeClick }: DistinctIdsCardProps) {
  const shown = shownIds(totals);
  const lines = linesOf(shown);
  const total = totals.rows[0];
  const chart = bucketTraceAggregateRows(series?.rows ?? [], scope.window).map(({ rows, ...labels }) => ({
    ...labels,
    ...Object.fromEntries(shown.map(id => [id.dataKey, count(rows[0], id)])),
  }));
  const step = intervalHours(scope.interval === '1d' ? '1d' : '1h');
  const loadingSeries = series === undefined;

  return (
    <ChartCard
      title={DISTINCT_IDS_TITLE}
      // Each id's range total, marked like its line: they count different things, so no one sum.
      // With no ids set, one plain 0, like any other empty card.
      total={
        shown.length
          ? shown.map(id => ({ label: id.label, value: formatCount(count(total, id)), color: id.color }))
          : formatCount(0)
      }
      toolbar={lines.length > 0 && <DistinctIdsLegend lines={lines} />}
    >
      <ChartArea isEmpty={!loadingSeries && shown.length === 0}>
        <MetricsLineChart
          lineStyle="thin"
          data={chart}
          series={lines}
          height="fill"
          xLabels="edges"
          showLegend={false}
          valueFormatter={formatCount}
          axisFormatter={formatAxisCount}
          onBucketClick={onTimeRangeClick && (row => onTimeRangeClick({ window: bucketWindow(Number(row.ts), step) }))}
          isLoading={loadingSeries}
          {...EDGE_BUCKET_AXIS}
        />
      </ChartArea>
    </ChartCard>
  );
}

/** The card while the host loads the range totals. */
export function DistinctIdsCardSkeleton() {
  return (
    <ChartCardSkeleton title={DISTINCT_IDS_TITLE} toolbar={false}>
      <ChartArea>
        <MetricsLineChart data={[]} series={[]} height="fill" showLegend={false} isLoading />
      </ChartArea>
    </ChartCardSkeleton>
  );
}

export type DistinctIdsCardErrorProps = {
  /** Why it failed, from `useMetricsDistinctIds`: an expired session, a missing permission or a refused query say so. */
  error: unknown;
  /** Sends the failed requests again. */
  onRetry: () => void;
  /** The range totals when they did load, for the legend. */
  totals?: AggregateTracesResponse;
  /** Shown when the session expired (a 401), with the host's way to log in again, e.g. `SessionExpired`. */
  sessionExpired?: ReactNode;
};

/** The card when one of its requests failed, with Retry. No total sits beside the error. */
export function DistinctIdsCardError({ error, onRetry, totals, sessionExpired }: DistinctIdsCardErrorProps) {
  const lines = linesOf(shownIds(totals));
  return (
    <ChartCard title={DISTINCT_IDS_TITLE} toolbar={lines.length > 0 && <DistinctIdsLegend lines={lines} />}>
      <ChartCardError error={error} onRetry={onRetry} sessionExpired={sessionExpired} />
    </ChartCard>
  );
}
